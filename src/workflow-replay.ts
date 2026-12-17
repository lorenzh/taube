import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ResolvedCaller, SessionRecord } from "./contract.ts";
import { canonical } from "./registry-overlay.ts";
import { stopRecord } from "./session-cli.ts";
import {
  adapterIsGone,
  findSessionByRequestId,
  isActive,
  listSessions,
  ownerState,
  readCurrentSessionState,
  sessionRecordPath,
} from "./sessions.ts";
import { sessionTargetAliases } from "./targets.ts";
import { readAttemptDelivery, readAttemptTurn } from "./turn-history.ts";
import {
  launcherFingerprint,
  type Mode,
  modeFailure,
  modeProblem,
  sameLauncher,
  type WorkflowModes,
} from "./workflow/modes.ts";
import { TerminalFailure } from "./workflow-dispatch.ts";
import { type Fields, fields } from "./workflow-format.ts";
import type { Manifest, WorkflowEvent } from "./workflow-journal.ts";
import { liveRequests } from "./workflow-permissions.ts";
import { checkedValue, lastReplyValue } from "./workflow-schema.ts";

export type Conversation = {
  target: string;
  native: string;
  sessionId: string;
  cwd: string;
  schemaText?: string;
  checked?: { mode: Mode; fingerprint: unknown; path: string };
};
type Pending = {
  prompt?: string;
  recovery?: boolean;
  correction: number;
  retry: number;
  conv?: Conversation;
  reply?: string;
};
type Attempt = { start: WorkflowEvent; end?: Fields; selected?: Fields };

function parent(path: string) {
  if (path.endsWith("]")) return path.replace(/\[\d+\]$/, "");
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (slash > dot) return path.slice(0, slash);
  return path.replace(/#\d+\.[^.[/]+$/, "");
}
function finished(data?: Fields) {
  return data?.status === "completed" || data?.status === "skipped";
}
function expectedCwd(start: Fields) {
  const claim = fields(start.claim);
  return claim.path
    ? join(String(claim.path), String(claim.relativeCwd))
    : String(start.cwd);
}
function recordedConversation({
  start,
  end,
}: Attempt): Conversation | undefined {
  const native = end?.acpSessionId ?? end?.native;
  if (typeof native !== "string" || typeof end?.sessionId !== "string") return;
  return {
    target: String(start.data.target),
    cwd: expectedCwd(start.data),
    native,
    sessionId: end.sessionId,
    checked: recordedMode(start),
  };
}

export class WorkflowReplay {
  steps = new Map<string, Fields>();
  states = new Map<string, Fields>();
  structures = new Map<string, Fields>();
  executed = new Set<string>();
  pending = new Map<string, Pending>();
  private stopped = new Set<string>();
  private aliases: ReadonlyMap<string, string> = new Map();
  private follows = new Map<string, Fields>();
  private attempts = new Map<string, Attempt>();
  private conversations = new Map<string, Map<string, Conversation>>();
  nextRequest = 0;
  executions = 0;
  manifest: Manifest;
  constructor(manifest: Manifest, history: WorkflowEvent[]) {
    this.manifest = manifest;
    for (const event of history) this.record(event);
    this.executions = this.executed.size;
  }
  private record(e: WorkflowEvent) {
    const { path, type, data } = e;
    if (!path) return;
    if (typeof data.requestId === "string" && /^d\d+$/.test(data.requestId))
      this.nextRequest = Math.max(
        this.nextRequest,
        Number(data.requestId.slice(1)),
      );
    switch (type) {
      case "step_finished":
        this.steps.set(path, data);
        if (data.status === "completed") this.executed.add(path);
        break;
      case "execution":
      case "spread_element_started":
      case "round_started":
      case "spread_started":
        this.executed.add(path);
        break;
      case "structure_checked":
        this.structures.set(path, fields(data.steps));
        this.executed.add(path);
        break;
      case "state_changed":
        this.states.set(path, data);
        break;
      case "follow_up":
        this.follows.set(String(data.requestId), data);
        break;
      case "dispatch_started":
        this.executed.add(path);
        this.attempts.set(path, { start: e });
        break;
      case "prompt_selected": {
        const attempt = this.attempts.get(path);
        if (
          !attempt ||
          attempt.start.data.requestId !== data.requestId ||
          attempt.selected
        )
          throw Error(`Unmatched prompt selection at ${path}.`);
        attempt.selected = data;
        break;
      }
      case "dispatch_finished":
        this.finishAttempt(path, data);
        break;
    }
  }
  private finishAttempt(path: string, data: Fields) {
    const attempt = this.attempts.get(path);
    if (!attempt || attempt.start.data.requestId !== data.requestId)
      throw Error(`Unmatched dispatch at ${path}.`);
    attempt.end = data;
    const conv = recordedConversation(attempt);
    if (data.status !== "completed" || !conv || path.endsWith("]")) return;
    const slash = path.lastIndexOf("/");
    const namespace = path.slice(0, slash + 1);
    const id = path
      .slice(slash + 1)
      .split(".")
      .at(-1) as string;
    const conversations =
      this.conversations.get(namespace) ?? new Map<string, Conversation>();
    const shared = [...conversations.values()].find(
      (c) =>
        c.native === conv.native &&
        c.target === conv.target &&
        c.cwd === conv.cwd,
    );
    if (shared) Object.assign(shared, conv);
    conversations.set(id, shared ?? conv);
    this.conversations.set(namespace, conversations);
  }
  async verifyLauncherModes(modes: WorkflowModes, root: Fields) {
    const required = new Map<string, Conversation>();
    for (const [prefix, conversations] of this.conversations) {
      const steps = prefix ? this.structures.get(prefix.slice(0, -1)) : root;
      for (const id of continuationOwners(steps ?? {}, prefix, (path) =>
        this.covered(path),
      )) {
        const conv = conversations.get(id);
        if (conv) required.set(conv.sessionId, conv);
      }
    }
    for (const { conv, reply } of this.pending.values())
      if (conv && reply === undefined) required.set(conv.sessionId, conv);
    if (!required.size) return;
    const records = new Map(
      (await listSessions()).map((record) => [record.id, record]),
    );
    for (const [id, conv] of required)
      verifyRecoveredLauncher(modes, conv, records.get(id));
  }
  namespace(prefix: string) {
    return new Map(this.conversations.get(prefix));
  }
  private covered(path: string): boolean {
    if (finished(this.steps.get(path))) return true;
    const ancestor = parent(path);
    return ancestor !== path && this.covered(ancestor);
  }
  private schema(path: string) {
    const parts = path.split("/");
    const local = parts.pop() as string;
    let steps = parts.length
      ? this.structures.get(parts.join("/"))
      : fields(this.manifest.workflow.steps);
    let step: Fields = {};
    for (const id of local.split(".")) {
      step = fields(steps?.[id.replace(/(?:#\d+|\[\d+\])$/, "")]);
      steps = fields(step.steps);
    }
    return step.schema === undefined ? undefined : fields(step.schema);
  }
  async prepare(interrupted = false, caller?: ResolvedCaller) {
    const sessions = await listSessions();
    if (interrupted)
      await reconcileChildren(
        this.manifest.runId,
        this.stopped,
        sessions,
        caller,
        new Map(
          [...this.attempts.values()].map(({ start }) => [
            String(start.data.requestId),
            start,
          ]),
        ),
      );
    this.aliases = await sessionTargetAliases();
    const diagnoses: string[] = [];
    const accounted = new Set<string>();
    for (const [path, attempt] of this.attempts) {
      if (this.covered(path)) continue;
      markAncestors(accounted, path);
      try {
        this.pending.set(
          path,
          await this.resolve(path, attempt, sessions, interrupted),
        );
      } catch (error) {
        diagnoses.push(
          `${path} (${attempt.start.data.requestId}): ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    this.checkRemaining(diagnoses, accounted, interrupted);
  }
  private checkRemaining(
    diagnoses: string[],
    accounted: Set<string>,
    interrupted: boolean,
  ) {
    for (const [path, step] of this.steps) {
      if (step.status !== "failed" || this.covered(path)) continue;
      if (!accounted.has(path)) diagnoses.push(`${path}: ${step.error}`);
    }
    if (diagnoses.length) throw Error(diagnoses.join("\n"));
    if (!interrupted && !this.pending.size)
      throw Error("No recoverable failed dispatch.");
    const needed = [...this.pending.values()].filter(
      (p) => p.reply === undefined,
    ).length;
    if (
      this.manifest.totals.dispatches + needed >
      Number(this.manifest.limits.maxDispatches)
    )
      throw Error(
        `Workflow reached maxDispatches for ${[...this.pending.keys()].join(", ")}.`,
      );
  }
  private async resolve(
    path: string,
    attempt: Attempt,
    sessions: SessionRecord[],
    interrupted: boolean,
  ): Promise<Pending> {
    const { start, end } = attempt;
    if (end?.preparationMismatch)
      throw Error("Dispatch changed the prepared conversation.");
    const turn = start.data;
    const record = findSessionByRequestId(
      sessions,
      String(turn.requestId),
      start.runId,
    );
    const queued = end?.status === "queued";
    const source = attemptSource(attempt, record, sessions);
    if (source) {
      verifySource(start, end, source, queued, this.aliases, this.stopped);
      if (!queued) this.checkFollowUp(start, source);
    }
    const evidence = await attemptEvidence(start, end, source, queued);
    const pending = pendingAttempt(attempt);
    if (
      evidence &&
      "correlationFailure" in evidence &&
      evidence.correlationFailure
    )
      throw Error(
        `${evidence.correlationFailure}: workflow attempt ${String(turn.requestId)} has no verified correlated reply.`,
      );
    const reply =
      evidence && "correlated" in evidence
        ? evidence.reply
        : (completedReply(end) ?? evidence?.reply);
    const sourceConv = this.originalConversation(start, sessions);
    const resolved =
      reply !== undefined
        ? this.completed(path, pending, attempt, reply, source, sessions)
        : this.uncompleted(attempt, source, {
            sessions,
            evidence,
            queued,
            sourceConv,
            record,
            interrupted,
          });
    if (resolved.conv) resolved.conv.checked = recordedMode(start);
    return resolved;
  }
  private uncompleted(
    attempt: Attempt,
    source: SessionRecord | undefined,
    {
      sessions,
      evidence,
      queued,
      sourceConv,
      record,
      interrupted,
    }: {
      sessions: SessionRecord[];
      evidence: Awaited<ReturnType<typeof readAttemptTurn>> | undefined;
      queued: boolean;
      sourceConv?: Conversation;
      record?: SessionRecord;
      interrupted: boolean;
    },
  ) {
    const { end } = attempt;
    if (end?.status === "completed" || record?.status === "completed")
      throw Error("Completed dispatch has no recoverable reply.");
    const delivery = deliveryState(end, record, evidence, queued);
    const code = fields(end?.failure).code ?? record?.failure?.code;
    // The writer syncs prompt_selected before releasing any bytes to the child.
    // After an interruption, a missing selection can prove it never released one.
    if (
      interrupted &&
      attempt.start.data.preparedDelivery === true &&
      !attempt.selected &&
      delivery !== true &&
      !evidence?.ambiguous &&
      [undefined, "owner_lost", "prompt_empty"].includes(
        code as string | undefined,
      )
    )
      return this.failed(
        attempt,
        "transport_closed",
        source,
        sessions,
        false,
        sourceConv,
      );
    if (delivery === null)
      throw Error(
        "Delivery unresolved; the pending prompt may already have been delivered.",
      );
    return this.failed(attempt, code, source, sessions, delivery, sourceConv);
  }
  private failed(
    attempt: Attempt,
    code: unknown,
    source: SessionRecord | undefined,
    sessions: SessionRecord[],
    delivery: boolean,
    sourceConv?: Conversation,
  ) {
    const { start } = attempt;
    const turn = start.data;
    const pending = pendingAttempt(attempt);
    if (permanent.has(String(code))) throw Error(String(code));
    if (delivery === false) {
      if (!new TerminalFailure("", code, false).retryable)
        throw Error("Undelivered failure is not a classified transient.");
      if (pending.retry >= Number(this.manifest.limits.retries))
        throw Error("Retry budget exhausted.");
      const conv = turn.sessionId
        ? (verifiedConversation(source, sessions, String(start.data.target)) ??
          sourceConv)
        : undefined;
      if (turn.sessionId && !conv)
        throw Error("Cannot verify original follow-up conversation.");
      return { ...pending, conv, retry: pending.retry + 1 };
    }
    const conv =
      verifiedConversation(source, sessions, String(start.data.target)) ??
      sourceConv;
    if (!conv)
      throw Error("Delivery unresolved; no verified resumable conversation.");
    return {
      ...pending,
      conv,
      recovery: true,
      prompt: recoveryPrompt(pending, attempt.selected?.prompt ?? turn.prompt),
    };
  }
  private checkFollowUp(start: WorkflowEvent, s: SessionRecord) {
    if (!start.data.sessionId) return;
    if (s.resumedFromSessionId !== start.data.sessionId)
      throw Error("Follow-up parent mismatch.");
    const follow = this.follows.get(String(start.data.requestId));
    if (s.acpSessionId && follow?.acpSessionId !== s.acpSessionId)
      throw Error("Follow-up native conversation changed.");
  }
  private originalConversation(
    start: WorkflowEvent,
    sessions: SessionRecord[],
  ) {
    if (!start.data.sessionId) return;
    const follow = this.follows.get(String(start.data.requestId));
    const s = sessions.find((s) => s.id === start.data.sessionId);
    if (
      !s ||
      follow?.sessionId !== s.id ||
      follow.acpSessionId !== s.acpSessionId
    )
      return;
    verifySource(start, undefined, s, true, this.aliases, this.stopped);
    // The failed attempt may itself have become the terminal child.
    if (
      sessions.some(
        (child) =>
          child.resumedFromSessionId === s.id &&
          (child.acpSessionId || isActive(child.status)),
      )
    )
      return;
    return verifiedConversation(s, sessions, String(start.data.target));
  }
  private completed(
    path: string,
    pending: Pending,
    attempt: Attempt,
    reply: string,
    source: SessionRecord | undefined,
    sessions: SessionRecord[],
  ) {
    const { start } = attempt;
    const schema = this.schema(path);
    try {
      if (schema) checkedValue(schema, lastReplyValue(reply));
    } catch (error) {
      if (pending.correction >= Number(this.manifest.limits.schemaRetries))
        throw Error("Schema correction budget exhausted.");
      const conv = verifiedConversation(
        source,
        sessions,
        String(start.data.target),
      );
      if (!conv)
        throw Error("Pending correction has no verified conversation.");
      return {
        ...pending,
        conv,
        correction: pending.correction + 1,
        retry: 0,
        prompt: `Correct your final JSON value. ${(error as Error).message}`,
      };
    }
    return {
      ...pending,
      reply,
      conv:
        recordedConversation(attempt) ??
        verifiedConversation(source, sessions, String(start.data.target)),
    };
  }
}
function* continuationOwners(
  steps: Fields,
  prefix: string,
  covered: (path: string) => boolean,
): Generator<string> {
  for (const [id, value] of Object.entries(steps)) {
    const path = `${prefix}${id}`;
    if (covered(path)) continue;
    const step = fields(value);
    if (typeof step.continue === "string") yield step.continue;
    yield* continuationOwners(fields(step.steps), `${path}.`, covered);
  }
}

function recordedMode(start: WorkflowEvent) {
  return {
    path: start.path ?? String(start.data.requestId),
    mode: {
      edits: start.data.edits === true,
      callerPermissions: start.data.callerPermissions === true,
    },
    fingerprint: start.data.launcherFingerprint,
  };
}

function verifyRecoveredLauncher(
  modes: WorkflowModes,
  conv: Conversation,
  record?: SessionRecord,
) {
  const { mode, fingerprint, path } = conv.checked ?? {
    mode: {
      edits: record?.acceptEdits === true,
      callerPermissions: record?.permissionMode === "caller",
    },
    path: conv.sessionId,
  };
  const binding = modes.get(conv.target, mode, path);
  if (
    record?.acpSessionId !== conv.native ||
    record.cwd !== conv.cwd ||
    !sameLauncher(binding, record.launcher, record.targetId) ||
    (typeof fingerprint === "string" &&
      fingerprint !== launcherFingerprint(binding))
  )
    throw modeFailure(
      modeProblem(
        path,
        conv.target,
        {
          ...mode,
          source: record?.launcher?.source ?? "unresolved",
        },
        "recorded launcher or conversation identity changed",
      ),
    );
}

// A channel that disappeared may still have a live worker or adapter. Only
// terminal attempt evidence, or verified loss of both owners, releases a turn.
async function reconcileChildren(
  runId: string,
  stopped: Set<string>,
  sessions: SessionRecord[],
  caller: ResolvedCaller | undefined,
  requests: Map<string, WorkflowEvent>,
) {
  for (const [index, session] of sessions.entries()) {
    if (session.dispatcher !== runId && session.workflow?.runId !== runId)
      continue;
    const attempt = requests.get(session.requestId ?? "");
    sessions[index] = await reconcileChild(
      runId,
      session,
      caller,
      session.dispatcher === runId &&
        !!attempt &&
        session.workflow?.step === attempt.path &&
        session.cwd === expectedCwd(attempt.data),
    );
    if (sessions[index].failure?.code === "owner_lost") stopped.add(session.id);
  }
}
async function reconcileChild(
  runId: string,
  session: SessionRecord,
  caller: ResolvedCaller | undefined,
  canStop: boolean,
) {
  const { session: current, owner } = await settleWorker(session, canStop);
  const key = `${current.id} (${current.requestId ?? runId})`;
  if (current.permissionPending) {
    const requests = caller ? await liveRequests(current, runId, caller) : [];
    throw Error(
      `Permission pending for ${key} (${requests.length} live requests); resolve it before continuing.`,
    );
  }
  if (isActive(current.status))
    throw Error(
      `Child ${key} is still active; wait for its result or stop it.`,
    );
  if (current.failure?.code === "owner_lost") {
    if (
      (await ownerState(owner)) !== "dead" ||
      !(await adapterIsGone(owner, current.adapterProcess))
    )
      throw Error(`Cannot establish child termination: ${key}.`);
  }
  return current;
}
async function settleWorker(session: SessionRecord, canStop: boolean) {
  const path = sessionRecordPath(session);
  let record = await readCurrentSessionState(path);
  if (
    !canStop ||
    !isActive(record.session.status) ||
    record.session.permissionMode === "caller"
  )
    return record;
  if ((await ownerState(record.owner)) !== "alive")
    throw Error(`Unknown active owner for ${session.id}.`);
  try {
    await stopRecord(record.session, false);
  } catch (error) {
    record = await readCurrentSessionState(path);
    if (isActive(record.session.status)) throw error;
  }
  const deadline = Date.now() + 10000;
  while (isActive(record.session.status) && Date.now() < deadline) {
    await delay(50);
    record = await readCurrentSessionState(path);
  }
  return record;
}
function markAncestors(paths: Set<string>, path: string) {
  while (!paths.has(path)) {
    paths.add(path);
    path = parent(path);
  }
}
const permanent = new Set([
  "auth_required",
  "model_unavailable",
  "effort_unavailable",
  "prompt_empty",
  "load_unsupported",
  "permission_required",
  "permission_rejected",
  "mode_unavailable",
  "mode_unconfirmed",
  "target_unknown",
  "target_not_installed",
  "caller_required",
  "caller_invalid",
  "caller_ambiguous",
  "caller_conflict",
]);
function completedReply(end?: Fields) {
  return end?.status === "completed" &&
    (end.exitCode === 0 || end.exitCode === undefined) &&
    typeof end.reply === "string"
    ? end.reply
    : undefined;
}
function verifySource(
  start: WorkflowEvent,
  end: Fields | undefined,
  s: SessionRecord,
  queued: boolean,
  aliases: ReadonlyMap<string, string>,
  stopped: Set<string>,
) {
  const target = start.data.target;
  const pathMatches =
    queued ||
    !s.workflow ||
    (s.workflow.step === start.path && s.workflow.runId === start.runId);
  if (
    !pathMatches ||
    s.dispatcher !== start.runId ||
    s.cwd !== expectedCwd(start.data) ||
    (s.target !== target &&
      (s.targetId ?? canonical(s.target, aliases)) !==
        canonical(String(target), aliases))
  )
    throw Error("Session scope, target or cwd mismatch.");
  if (end?.sessionId && end.sessionId !== s.id)
    throw Error("Session identity mismatch.");
  if (end?.acpSessionId && end.acpSessionId !== s.acpSessionId)
    throw Error("Native conversation mismatch.");
  if (
    isActive(s.status) ||
    s.permissionPending ||
    (s.failure?.code === "owner_lost" && !stopped.has(s.id))
  )
    throw Error("Session is still active.");
}
function verifiedConversation(
  source: SessionRecord | undefined,
  sessions: SessionRecord[],
  target: string,
): Conversation | undefined {
  if (!source?.acpSessionId) return;
  if (
    sessions.some(
      (s) =>
        s.resumedFromSessionId === source.id &&
        (s.acpSessionId || isActive(s.status)),
    )
  )
    throw Error("Conversation has a newer continuation.");
  return {
    sessionId: source.id,
    native: source.acpSessionId,
    cwd: source.cwd,
    target,
  };
}
function deliveryState(
  end: Fields | undefined,
  record: SessionRecord | undefined,
  e: Awaited<ReturnType<typeof readAttemptTurn>> | undefined,
  queued: boolean,
) {
  const values = queued
    ? [e?.delivery]
    : [e?.delivery, end?.promptDelivered, record?.promptDelivered];
  if (values.includes(true)) return true;
  if (e?.ambiguous) return null;
  return values.includes(false) ? false : null;
}

function recoveryPrompt(pending: Pending, previous: unknown) {
  const prompt = pending.correction
    ? "Correct the pending workflow result in this conversation. Return a corrected final JSON value."
    : "Finish the pending workflow step in this conversation. Return its final result.";
  if (
    pending.recovery ||
    previous === prompt ||
    (typeof previous === "string" &&
      previous.startsWith(`${prompt}\n\nReturn JSON matching this schema:\n`))
  )
    throw Error(
      "The recovery prompt was already delivered; no repeat is allowed.",
    );
  return prompt;
}

function pendingAttempt({ start: { data: turn } }: Attempt) {
  const prompt = turn.pendingPrompt ?? turn.prompt;
  return {
    prompt: typeof prompt === "string" ? prompt : undefined,
    recovery: turn.recovery === true,
    correction: Number(turn.correction ?? 0),
    retry: Number(turn.retry ?? 0),
  };
}

async function attemptEvidence(
  start: WorkflowEvent,
  end: Fields | undefined,
  source: SessionRecord | undefined,
  queued: boolean,
) {
  const requestId = String(start.data.requestId);
  if (source)
    return readAttemptTurn(
      source,
      requestId,
      queued ? String(end?.messageId) : undefined,
    );
  if (!queued && typeof end?.sessionId === "string")
    return readAttemptDelivery(end.sessionId, requestId);
}

function attemptSource(
  { start, end }: Attempt,
  record: SessionRecord | undefined,
  sessions: SessionRecord[],
) {
  const reported = sessions.find((s) => s.id === end?.sessionId);
  if (end?.status === "queued") {
    if (reported && reported.id !== start.data.sessionId)
      throw Error("Queued receipt names a different conversation.");
    return reported;
  }
  if (reported && reported.id !== record?.id)
    throw Error("Receipt does not match the registered request.");
  return record;
}
