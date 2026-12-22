import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  appendFile,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { McpServer } from "@agentclientprotocol/sdk";
import { unknownCaller } from "./caller.ts";
import { durableJson } from "./config/receiver-home.ts";
import type {
  Caller,
  CallerIdentity,
  DispatchDefaults,
  DispatcherLocation,
  FinishedStatus,
  Group,
  InterruptEntry,
  ModelReport,
  PermissionMode,
  ResolvedCaller,
  ResultFileOutcome,
  Selection,
  SelectionConfigIds,
  SelectionValues,
  SessionLauncher,
  SessionRecord,
  SessionStatus,
  Worktree,
} from "./contract.ts";
import type { RequestRegistration } from "./dispatch/request-receipt.ts";
import { DispatchError, requestConflict } from "./dispatch-error.ts";
import { taubeHome } from "./home.ts";
import { linuxHostId, recordedLocalBoot } from "./linux-boot.ts";
import { removeQuestionEndpoint } from "./session-channel.ts";
import { leasePath, withSessionLock } from "./session-lease.ts";
import { ActivityWindow } from "./sessions/activity.ts";
import {
  type ContextUpdate,
  changedContextWindow,
} from "./sessions/context-window.ts";
import type {
  CallerQuestion,
  CallerQuestionAnswer,
} from "./sessions/question.ts";
import { recoverQuestion } from "./sessions/question-recovery.ts";
import { exitCodes } from "./shared/exit-codes.ts";
import { isRecord } from "./shared/record.ts";

export function parseOrigin(value: unknown): SessionRecord["origin"] {
  if (!isRecord(value)) return;
  const { hostname } = value;
  if (
    typeof hostname === "string" &&
    hostname.length > 0 &&
    hostname.length <= 64 &&
    !/[^A-Za-z0-9._-]/.test(hostname)
  )
    return { hostname };
}

export function isActive(
  status: SessionStatus,
): status is "queued" | "running" {
  return status === "running" || status === "queued";
}
export function isTerminal(status: SessionStatus): status is FinishedStatus {
  return (
    status === "completed" || status === "failed" || status === "interrupted"
  );
}

// Node's VT stripper can leave OSC payloads that contain spaces.
// biome-ignore lint/suspicious/noControlCharactersInRegex: Match OSC and its BEL or ST terminators.
const oscSequence = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\x9d]*(?:\x07|\x1b\\|\x9c)/gu;

export function initialSelection({
  model = null,
  effort = null,
}: Partial<SelectionValues> = {}): Selection {
  return {
    requested: { model, effort },
    confirmed: { model: null, effort: null },
  };
}

export type DispatchProvenance = DispatcherLocation & {
  caller: ResolvedCaller;
};

export type Owner = {
  lease?: true;
  pid: number;
  identity: string | null;
  hostId?: string;
  pidNamespace?: string;
  timeNamespace?: string;
};
type CancelledTurn = { number: number; finishedAt: string };
export type SessionWithQuestions = SessionRecord & {
  questions?: { question: CallerQuestion; answer?: CallerQuestionAnswer }[];
};

export function publicSession<T extends SessionRecord>(
  session: T,
): Omit<T, "questions"> {
  const { questions: _private, ...record } = session as T &
    SessionWithQuestions;
  return record;
}

// Associate private grants with a selected source without adding properties
// to the public object copied by watch, list and result projections.
export const privateServers = new WeakMap<
  Pick<SessionRecord, "id">,
  McpServer[]
>();
export type StoredSession = {
  mcpServers?: McpServer[];
  owner?: Owner;
  requestRegistration?: RequestRegistration;
  replayBound?: true;
  session: SessionWithQuestions;
  // Exact-turn readers can see an acknowledgement before the canonical end.
  cancelledTurns?: CancelledTurn[];
};

export function sessionsDirectory() {
  return join(taubeHome(), "sessions");
}

type SessionRecordKey = Pick<
  SessionRecord,
  "id" | "dispatcher" | "requestId" | "requestIdScope" | "dispatcherProject"
> & {
  caller?: { host: string | null; conversationId: string | null } | null;
};

export function sessionRecordName({
  id,
  dispatcher,
  requestId,
  requestIdScope,
  caller,
  dispatcherProject,
}: SessionRecordKey) {
  const identity =
    requestIdScope === "caller-project"
      ? [
          "caller-project",
          caller?.host,
          caller?.conversationId,
          dispatcherProject,
          requestId,
        ]
      : [dispatcher, requestId];
  const basename =
    requestId === undefined
      ? id
      : `request-${createHash("sha256")
          .update(JSON.stringify(identity))
          .digest("hex")}`;
  return `${basename}.json`;
}

export function sessionRecordPath(session: SessionRecordKey) {
  return join(sessionsDirectory(), sessionRecordName(session));
}

export function matchesAliasScope(
  entry: SessionRecord,
  provenance: DispatchProvenance,
) {
  return (
    entry.caller?.host === provenance.caller.host &&
    entry.caller.conversationId === provenance.caller.conversationId &&
    entry.dispatcherProject === provenance.dispatcherProject
  );
}

export function findSessionByRequestId(
  sessions: SessionRecord[],
  requestId: string,
  dispatcher: string | null,
): SessionRecord | undefined {
  const matches = sessions.filter(
    (session) =>
      session.requestId === requestId &&
      session.requestIdScope !== "caller-project" &&
      (dispatcher === null || session.dispatcher === dispatcher),
  );
  if (matches.length > 1)
    throw new Error(
      `Request ID ${requestId} is ambiguous in the selected scope. Select a dispatcher with --dispatcher ID.`,
    );
  return matches[0];
}

export function matchesStatus(session: SessionRecord, status?: string) {
  return (
    status === undefined ||
    (status === "finished"
      ? isTerminal(session.status)
      : session.status === status)
  );
}

async function linuxProcessView() {
  if (process.platform !== "linux") return;
  try {
    const [boot, pidNamespace, timeNamespace, status] = await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readlink("/proc/self/ns/pid"),
      readlink("/proc/self/ns/time").catch(() => undefined),
      readFile("/proc/self/status", "utf8"),
    ]);
    // An inherited procfs can index processes by an ancestor namespace's PIDs.
    // NSpid lists every PID from the procfs mount's namespace down to ours.
    const pids = /^NSpid:(.*)$/m.exec(status)?.[1]?.trim();
    if (pids === String(process.pid) && boot.trim() && pidNamespace)
      return { boot: boot.trim(), pidNamespace, timeNamespace };
  } catch {
    // The sandbox can hide any of these files.
  }
}

async function linuxProcessStat(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  // The comm field can contain spaces and parentheses. The suffix starts at field 3.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (/^\d+$/.test(fields[19]))
    return {
      start: fields[19],
      zombie: fields[0] === "Z" || fields[0] === "X",
    };
}

export async function currentOwner(): Promise<Owner> {
  const pid = process.pid;
  const view = await linuxProcessView();
  if (view) {
    const stat = await linuxProcessStat(pid).catch(() => undefined);
    if (stat)
      return {
        pid,
        identity: `${view.boot}:${stat.start}`,
        hostId: await linuxHostId(),
        pidNamespace: view.pidNamespace,
        timeNamespace: view.timeNamespace,
      };
  }
  return { pid, identity: null };
}

async function ownerProcessesVisible(
  owner: Owner | undefined,
  sameBoot: boolean,
) {
  if (process.platform !== "linux") return true;
  const view = await linuxProcessView();
  return (
    !!view &&
    owner?.pidNamespace === view.pidNamespace &&
    (!sameBoot || owner.identity?.split(":")[0] === view.boot)
  );
}

// A terminal record fences its runner. A spawned adapter may still own a
// separate process group, so reclamation also needs evidence that it is gone.
export async function adapterIsGone(
  owner: StoredSession["owner"],
  adapter: SessionRecord["adapterProcess"],
  sameBoot = true,
) {
  if (adapter === null) return true;
  if (
    !adapter ||
    adapter === "starting" ||
    !(await ownerProcessesVisible(owner, sameBoot))
  )
    return false;
  if (
    !Number.isSafeInteger(adapter.pid) ||
    adapter.pid < 1 ||
    !Number.isSafeInteger(adapter.pgid) ||
    adapter.pgid < 1
  )
    return false;
  try {
    process.kill(process.platform === "win32" ? adapter.pid : -adapter.pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function ownerIdentity(owner: Owner | undefined) {
  if (
    !owner?.pidNamespace ||
    typeof owner.identity !== "string" ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0
  )
    return;
  const identity = /^([^:]+):(\d+)$/.exec(owner.identity);
  if (!identity) return;
  const [, boot, start] = identity;
  return { owner, boot, start };
}

export async function ownerState(
  owner: Owner | undefined,
): Promise<"alive" | "dead" | "unknown"> {
  const identity = ownerIdentity(owner);
  if (!identity) return "unknown";
  const { boot, start } = identity;
  const view = await linuxProcessView();
  if (!view) return "unknown";
  if (boot !== view.boot) {
    const local = identity.owner.hostId
      ? identity.owner.hostId === (await linuxHostId())
      : await recordedLocalBoot(boot, view.boot);
    return local ? "dead" : "unknown";
  }
  if (identity.owner.pidNamespace !== view.pidNamespace) return "unknown";
  return localOwnerState(identity.owner, start, view.timeNamespace);
}

async function localOwnerState(
  owner: Owner,
  start: string,
  timeNamespace: string | undefined,
): Promise<"alive" | "dead" | "unknown"> {
  try {
    const stat = await linuxProcessStat(owner.pid);
    if (stat?.zombie) return "dead";
    if (!stat || !owner.timeNamespace || owner.timeNamespace !== timeNamespace)
      return "unknown";
    return stat.start === start ? "alive" : "dead";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        process.kill(owner.pid, 0);
      } catch (probe) {
        if ((probe as NodeJS.ErrnoException).code === "ESRCH") return "dead";
      }
    }
    return "unknown";
  }
}

export async function ownerIsDead(owner: Owner | undefined) {
  return (await ownerState(owner)) === "dead";
}

export async function publishJson(
  path: string,
  value: unknown,
  publish = rename,
  temporaryPrefix = path,
) {
  const temporary = `${temporaryPrefix}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), {
      mode: 0o600,
      flag: "wx",
    });
    await publish(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function duplicateRequest(session: SessionRecord, replayable: boolean) {
  if (replayable) return requestConflict(session.requestId);
  const { requestId, requestIdScope } = session;
  return new Error(
    requestIdScope === "caller-project"
      ? `Alias ${requestId} already exists for this caller and project.`
      : `Request ID ${requestId} already exists for this dispatcher.`,
  );
}

async function claimSessionRecord(
  record: StoredSession,
  path: string,
  lease: string,
) {
  const { session } = record;
  const { id, requestId } = session;
  // Claim a fresh ID so failed publication can safely remove its private lock.
  await mkdir(dirname(lease), { recursive: true, mode: 0o700 });
  await writeFile(`${lease}.lock`, "", { mode: 0o600, flag: "wx" });
  try {
    await withSessionLock(
      id,
      async () => {
        await writeFile(lease, "", { mode: 0o600, flag: "wx" });
        try {
          if (record.replayBound) await durableJson(path, record, true);
          else
            await publishJson(
              path,
              record,
              requestId === undefined ? rename : link,
            );
        } catch (error) {
          await rm(lease, { force: true });
          throw error;
        }
      },
      undefined,
      lease,
    );
  } catch (error) {
    await rm(`${lease}.lock`, { force: true });
    if (
      requestId !== undefined &&
      (error as NodeJS.ErrnoException).code === "EEXIST"
    )
      throw duplicateRequest(session, !!record.replayBound);
    throw error;
  }
}

async function reclaimSession(
  record: StoredSession,
  path: string,
  lease: string,
) {
  const claimed = await withSessionLock(record.session.id, async () => {
    const current: StoredSession = JSON.parse(await readFile(path, "utf8"));
    if (
      current.session.id !== record.session.id ||
      !current.replayBound ||
      !isActive(current.session.status) ||
      current.session.adapterProcess !== null ||
      current.session.promptDelivered !== false ||
      !(await ownerIsDead(current.owner))
    )
      return false;
    await writeFile(lease, "", { mode: 0o600 });
    await durableJson(path, record);
    return true;
  });
  if (!claimed)
    throw new DispatchError("The original worker cannot be replaced.", {
      code: "request_start_uncertain",
    });
}

export async function publishCommittedSession(
  path: string,
  value: StoredSession,
) {
  await publishJson(path, value, async (temporary, destination) => {
    const file = await open(temporary, "r+");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, destination);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  });
}

export async function startSession(
  target: string,
  cwd: string,
  dispatcher: string | null,
  id: string = randomUUID(),
  {
    targetId,
    launcher,
    requestId,
    requestIdScope,
    requestRegistration,
    reclaim,
    resumedFromSessionId,
    permissionMode = "deny",
    mcpServers,
    allowances = [],
    selection = initialSelection(),
    dispatchDefaults,
    interruptNote = true,
    requestedMode,
    acceptEdits,
    caller = unknownCaller,
    origin,
    dispatcherCwd,
    dispatcherProject,
    group,
    setup,
    worktree,
    workflow,
    queued = false,
    onFenced,
  }: Partial<DispatcherLocation> & {
    mcpServers?: McpServer[];
    group?: Group;
    setup?: SessionRecord["setup"];
    worktree?: Worktree;
    workflow?: SessionRecord["workflow"];
    queued?: boolean;
    onFenced?: () => void;
    caller?: Caller;
    origin?: SessionRecord["origin"];
    targetId?: string;
    launcher?: SessionLauncher;
    requestId?: string;
    requestIdScope?: SessionRecord["requestIdScope"];
    requestRegistration?: RequestRegistration;
    reclaim?: SessionRecord;
    resumedFromSessionId?: string;
    permissionMode?: PermissionMode;
    allowances?: string[];
    selection?: Selection;
    dispatchDefaults?: DispatchDefaults;
    interruptNote?: boolean;
    requestedMode?: string;
    acceptEdits?: boolean;
  } = {},
) {
  const directory = sessionsDirectory();
  await mkdir(directory, { mode: 0o700, recursive: true });
  // The named record itself is the claim. A crash before link leaves only an
  // ignored temporary file. After link, even an interrupted owner has history.
  if (
    requestIdScope === "caller-project" &&
    (!requestId || caller.source === "unknown" || !dispatcherProject)
  )
    throw new Error("An alias requires a caller conversation and project.");
  const owner = { ...(await currentOwner()), lease: true as const };
  const initialTiming = {
    firstOutputAt: null,
    permissionWaitMs: 0,
    queueWaitMs: 0,
    slotWaitMs: 0,
  };
  const startedAt = new Date().toISOString();
  let session: SessionRecord = reclaim ?? {
    workflow,
    group,
    setup,
    worktree,
    adapterProcess: null,
    promptDelivered: false,
    resultFile: null,
    resultFileSource: null,
    id,
    requestId,
    requestIdScope,
    resumedFromSessionId,
    permissionMode,
    allowances,
    acceptEdits,
    acpSessionId: null,
    dispatchDefaults,
    interruptNote,
    sessionMode: { requested: requestedMode ?? null, applied: null },
    selection,
    target,
    targetId,
    launcher,
    cwd,
    dispatcher,
    caller,
    origin,
    dispatcherCwd,
    dispatcherProject,
    status: queued ? "queued" : "running",
    queuedAt: queued ? startedAt : null,
    runStartedAt: queued ? null : startedAt,
    timing: initialTiming,
    startedAt,
    finishedAt: null,
    exitCode: null,
  };
  const path = sessionRecordPath(session);
  const lease = leasePath(id);
  const record: StoredSession = {
    mcpServers,
    session,
    owner,
    replayBound: requestRegistration ? true : undefined,
  };
  if (reclaim) await reclaimSession(record, path, lease);
  else await claimSessionRecord(record, path, lease);
  let sessionRequestedMode = requestedMode;
  let pending = Promise.resolve();
  let closed = false;
  const activity = new ActivityWindow();
  let lastActivityAt = session.lastActivityAt;
  function close() {
    closed = true;
    clearInterval(heartbeat);
    activity.cancel();
  }
  function checkedWrite(operation: () => Promise<void>) {
    const write = pending.then(async () => {
      if (closed) return;
      const active = await withSessionLock(
        id,
        async () => {
          let current: StoredSession | undefined;
          try {
            current = JSON.parse(await readFile(path, "utf8"));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          if (
            current?.session.id !== id ||
            current.owner?.pid !== owner.pid ||
            current.owner.identity !== owner.identity ||
            !isActive(current.session.status)
          ) {
            return false;
          }
          await operation();
          return true;
        },
        undefined,
        lease,
        true,
      );
      if (!active) {
        close();
        onFenced?.();
      }
    });
    pending = write.catch(() => {});
    return write;
  }
  let renewing = false;
  const heartbeat = setInterval(async () => {
    if (renewing || isTerminal(session.status)) return;
    renewing = true;
    try {
      await checkedWrite(() => {
        const now = new Date();
        return utimes(lease, now, now);
      });
    } catch (error) {
      console.error("taube: could not renew the session lease:", error);
    } finally {
      renewing = false;
    }
  }, 15_000).unref();
  let cancelledTurns: CancelledTurn[] = [];
  function update(changes: Partial<SessionWithQuestions>) {
    if (lastActivityAt && lastActivityAt !== session.lastActivityAt) {
      activity.published();
      session = { ...session, ...changes, lastActivityAt };
    } else session = { ...session, ...changes };
    const snapshot = {
      mcpServers,
      owner,
      session,
      replayBound: requestRegistration ? (true as const) : undefined,
      cancelledTurns: cancelledTurns.length ? cancelledTurns : undefined,
    };
    return checkedWrite(async () => {
      if (
        isTerminal(snapshot.session.status) ||
        changes.eventWatermark !== undefined ||
        changes.worktree?.delivery !== undefined
      )
        await publishCommittedSession(path, snapshot);
      else await publishJson(path, snapshot);
      if (isTerminal(snapshot.session.status)) {
        close();
        await rm(lease, { force: true });
      }
    });
  }
  function observeTurn(
    at: string | undefined,
    firstOutputAt: string | undefined,
    fail: (error: unknown) => void,
  ) {
    if (closed || session.status !== "running") return;
    // All event times are fixed-width UTC strings with milliseconds.
    const advanced = at && (!lastActivityAt || at > lastActivityAt);
    if (advanced) lastActivityAt = at;
    const timing = session.timing ?? initialTiming;
    if (
      firstOutputAt &&
      (!timing.firstOutputAt || firstOutputAt < timing.firstOutputAt)
    )
      return update({ timing: { ...timing, firstOutputAt } });
    if (advanced && activity.ready(() => void update({}).catch(fail)))
      return update({});
  }
  function confirmedAt(
    values: SelectionValues,
    source?: Selection,
    at = new Date().toISOString(),
  ) {
    return source?.confirmedAt &&
      source.confirmed.model === values.model &&
      source.confirmed.effort === values.effort
      ? source.confirmedAt
      : at;
  }
  return {
    id,
    owner,
    checkedWrite,
    observeTurn,
    admitted() {
      const now = new Date();
      return update({
        status: "running",
        runStartedAt: now.toISOString(),
        timing: {
          ...initialTiming,
          slotWaitMs: Math.max(0, now.getTime() - Date.parse(startedAt)),
        },
      });
    },
    configureLauncher(
      launcher: SessionLauncher,
      mode?: string,
      dispatchDefaults?: DispatchDefaults,
    ) {
      sessionRequestedMode = mode;
      // A reclaim may configure a launcher without repeating the defaults.
      // Spreading undefined over them would drop part of the receipt.
      return update({
        launcher,
        ...(dispatchDefaults !== undefined && { dispatchDefaults }),
        sessionMode: {
          requested: mode ?? null,
          applied: session.sessionMode?.applied ?? null,
        },
      });
    },
    requestId,
    requestIdScope,
    get callerTools() {
      return session.callerTools;
    },
    setCallerTools(callerTools: NonNullable<SessionRecord["callerTools"]>) {
      return update({ callerTools });
    },
    get eventWatermark() {
      return session.eventWatermark;
    },
    initializeCallerState() {
      return update({ eventWatermark: 0 });
    },
    get progress() {
      return session.progress;
    },
    setProgress(
      progress: NonNullable<SessionRecord["progress"]>,
      eventWatermark: number,
    ) {
      return update({ progress, eventWatermark });
    },
    setQuestions(
      questions: NonNullable<SessionWithQuestions["questions"]>,
      pending: boolean,
      eventWatermark: number,
    ) {
      return update({
        eventWatermark,
        questions: structuredClone(questions),
        questionPending: pending || undefined,
        questionId: pending ? questions.at(-1)?.question.id : undefined,
      });
    },
    get promptDelivered() {
      return session.promptDelivered ?? null;
    },
    setPromptDelivered(promptDelivered: boolean | null) {
      return update({ promptDelivered });
    },
    get setup() {
      return session.setup;
    },
    setSetup(setup: SessionRecord["setup"]) {
      return update({ setup });
    },
    saveDelivery(delivery: NonNullable<Worktree["delivery"]>) {
      if (!session.worktree) throw new Error("Missing session worktree.");
      return update({ worktree: { ...session.worktree, delivery } });
    },
    get worktree() {
      return session.worktree;
    },
    adapterProcess(adapterProcess: SessionRecord["adapterProcess"]) {
      return update({ adapterProcess });
    },
    async sample(turn: number | null, status: SessionRecord["status"]) {
      const tree = session.worktree;
      if (!tree) return;
      const { changes } = await import("./worktree.ts");
      let next: Worktree;
      try {
        const counts = await changes(tree);
        const seq = tree.changesSeq + 1;
        const sample = {
          seq,
          turn,
          status,
          at: new Date().toISOString(),
          changes: counts,
        };
        await checkedWrite(async () => {
          const dir = join(taubeHome(), "worktree-changes");
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await appendFile(
            join(dir, `${id}.ndjson`),
            `${JSON.stringify(sample)}\n`,
            { mode: 0o600 },
          );
        });
        next = {
          ...tree,
          changes: counts,
          changesSeq: seq,
          changesError: undefined,
        };
      } catch (error) {
        next = {
          ...tree,
          changesError: error instanceof Error ? error.message : String(error),
        };
      }
      if (turn === null)
        session = { ...session, worktree: next }; // Published with the terminal status.
      else await update({ worktree: next });
    },
    restoringSelection: false,
    get times() {
      const { startedAt, finishedAt, timing } = session;
      return { startedAt, finishedAt, timing };
    },
    updateTiming(change: Partial<NonNullable<SessionRecord["timing"]>>) {
      return update({
        timing: {
          ...(session.timing ?? initialTiming),
          ...change,
        },
      });
    },
    get acpSessionId() {
      return session.acpSessionId;
    },
    get sessionMode() {
      return session.sessionMode;
    },
    get warnings() {
      return session.warnings;
    },
    get interrupted() {
      return session.interrupted;
    },
    acknowledgeCancellation(turn: CancelledTurn) {
      cancelledTurns = [...cancelledTurns, turn];
      return update({});
    },
    recordInterrupt(entry: InterruptEntry) {
      cancelledTurns = cancelledTurns.filter(
        ({ number }) => number !== entry.turn,
      );
      const interrupted = [...(session.interrupted ?? []), entry].sort(
        (a, b) => a.turn - b.turn,
      );
      return update({ interrupted });
    },
    async resolveLatest(model: string | null) {
      if (!model)
        throw new DispatchError(
          "Cannot resolve latest: the adapter did not advertise a current model ID.",
          { code: "model_unavailable", model: "latest" },
        );
      await update({
        selection: {
          ...session.selection,
          requested: { ...session.selection.requested, model },
        },
      });
    },
    addWarning(warning: string) {
      return update({ warnings: [...(session.warnings ?? []), warning] });
    },
    setMode(applied: string | null, warning?: string) {
      return update({
        sessionMode: { requested: sessionRequestedMode ?? null, applied },
        ...(warning && { warnings: [...(session.warnings ?? []), warning] }),
      });
    },
    get selection() {
      return session.selection;
    },
    attach: (
      acpSessionId: string,
      confirmed = session.selection.confirmed,
      selectionConfigIds?: SelectionConfigIds,
      restoring = false,
      source?: Selection,
      appliedMode: string | null = null,
    ) =>
      update({
        acpSessionId,
        sessionMode: {
          requested: sessionRequestedMode ?? null,
          applied: appliedMode,
        },
        selectionConfigIds,
        selection: {
          ...session.selection,
          confirmed,
          confirmedAt: restoring
            ? undefined
            : confirmedAt(confirmed, source ?? session.selection),
        },
        // A killed process cannot write its terminal record, so the running
        // record already marks a restore whose goal is not yet confirmed.
        restoreFailed: restoring || undefined,
      }),
    restored: (source?: Selection) =>
      update({
        restoreFailed: undefined,
        selection: {
          ...session.selection,
          confirmedAt: confirmedAt(session.selection.confirmed, source),
        },
      }),
    confirm: (
      confirmed: SelectionValues,
      selectionConfigIds?: SelectionConfigIds,
      at?: string,
    ) =>
      update({
        selectionConfigIds,
        selection: {
          ...session.selection,
          confirmed,
          confirmedAt: session.restoreFailed
            ? undefined
            : confirmedAt(confirmed, session.selection, at),
        },
      }),
    setPermissionPending(pending: boolean) {
      const permissionPending = pending ? true : undefined;
      if (
        isActive(session.status) &&
        session.permissionPending !== permissionPending
      )
        return update({ permissionPending });
    },
    reportContextWindow(report: ContextUpdate) {
      if (isTerminal(session.status)) return;
      const contextWindow = changedContextWindow(session.contextWindow, report);
      if (contextWindow) return update({ contextWindow });
    },
    finish: (
      status: FinishedStatus,
      exitCode: number,
      {
        error,
        ...details
      }: Pick<
        SessionRecord,
        | keyof ResultFileOutcome
        | keyof ModelReport
        | "failure"
        | "error"
        | "restoreFailed"
      > = {},
    ) => {
      const message =
        status === "completed" || error == null
          ? undefined
          : shortenError(
              stripVTControlCharacters(error.replace(oscSequence, ""))
                .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
                .trim(),
            ).toWellFormed() || `Dispatch ${status}.`;
      cancelledTurns = [];
      return update({
        status,
        ...(session.status === "queued" && {
          timing: {
            ...initialTiming,
            slotWaitMs: Math.max(0, Date.now() - Date.parse(startedAt)),
          },
        }),
        exitCode,
        reportedModelSource: details.reportedModel ? "adapter" : "unavailable",
        ...details,
        error: message,
        permissionPending: undefined,
        finishedAt: new Date().toISOString(),
      });
    },
  };
}

const errorLimit = 1024;
const errorGap = " … ";

// Adapters often put the useful detail last, so a long error keeps both ends.
function shortenError(text: string): string {
  if (text.length <= errorLimit) return text;
  const head = Math.ceil((errorLimit - errorGap.length) / 2);
  const tail = errorLimit - errorGap.length - head;
  return (
    text.slice(0, head).trimEnd() + errorGap + text.slice(-tail).trimStart()
  );
}

async function recoverOpeningDelivery(session: SessionRecord) {
  if (session.promptDelivered !== null) return session.promptDelivered ?? null;
  const { readOpeningDelivery } = await import("./turn-history.ts");
  return readOpeningDelivery(session.id);
}

async function sessionLeaseMtime(id: string) {
  try {
    return (await stat(leasePath(id))).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function leaseStillProtects(mtime: number | undefined, session: SessionRecord) {
  return mtime === undefined
    ? session.eventWatermark !== undefined
    : Date.now() - mtime <= 90_000;
}

export async function deriveOrphan(
  { session, owner }: StoredSession,
  forceLegacy = false,
): Promise<SessionRecord | undefined> {
  if (isTerminal(session.status)) return;
  const state = await ownerState(owner);
  if (state === "alive") return;
  let mtime: number | undefined;
  if (owner?.lease === true) {
    mtime = await sessionLeaseMtime(session.id);
    if (state === "unknown" && leaseStillProtects(mtime, session)) return;
  } else if (state === "unknown" && !forceLegacy) return;
  const finishedAt = new Date(
    Math.max(Date.parse(session.startedAt), mtime ?? Date.now()),
  ).toISOString();
  return {
    ...session,
    promptDelivered: await recoverOpeningDelivery(session),
    status: "interrupted",
    reportedModelSource: "unavailable",
    finishedAt,
    exitCode: exitCodes.ownerLost,
    permissionPending: undefined,
    failure: { code: "owner_lost" },
    error: `Owner lost: no lease renewal since ${finishedAt}.`,
  };
}

function applyReadDefaults(session: SessionRecord) {
  session.promptDelivered ??= null;
  session.queuedAt ??= null;
  if (session.runStartedAt === undefined)
    session.runStartedAt = session.startedAt;
  if (session.timing) session.timing.slotWaitMs ??= 0;
  session.selection ??= initialSelection();
  if (["completed", "failed", "interrupted"].includes(session.status))
    session.reportedModelSource ??= session.reportedModel
      ? "adapter"
      : "unavailable";
}

async function readRecordFile(
  path: string,
): Promise<StoredSession | undefined> {
  try {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!(await file.stat()).isFile()) return;
      return JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (
      ["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return;
    throw error;
  }
}

function recoveredQuestions(
  session: SessionWithQuestions,
  answer?: CallerQuestionAnswer,
) {
  if (!answer) return session.questions;
  return session.questions?.map((entry) =>
    entry.question.id === answer.questionId ? { ...entry, answer } : entry,
  );
}

export async function persistOrphan(
  path: string,
  selectedId: string,
  forceLegacy = false,
) {
  async function inspect(write: boolean) {
    const record = await readRecordFile(path);
    if (!record || record.session.id !== selectedId) return;
    const orphan = await deriveOrphan(record, forceLegacy && write);
    applyReadDefaults(orphan ?? record.session);
    const selected: SessionWithQuestions = orphan ?? record.session;
    if (!write) return selected;
    if (orphan) {
      await publishCommittedSession(path, { ...record, session: orphan });
      await removeQuestionEndpoint(selectedId).catch(() => undefined);
    }
    const recovered = await recoverQuestion(selected).catch(() => undefined);
    if (!recovered) return selected;
    const { eventWatermark, answer, admitted } = recovered;
    const settled = {
      ...selected,
      eventWatermark,
      questions: admitted
        ? [...(selected.questions ?? []), { question: admitted }]
        : recoveredQuestions(selected, answer),
      questionPending: undefined,
      questionId: undefined,
    };
    await publishCommittedSession(path, { ...record, session: settled });
    return settled;
  }
  const locked = await withSessionLock(
    selectedId,
    async () => ({ session: await inspect(true) }),
    5000,
  );
  return locked ? locked.session : inspect(false);
}

type PersistOrphans = boolean | ((session: SessionRecord) => boolean);

// A read-only watch can still report the derived state.
function readOnlyStore(error: unknown) {
  const { code, errcode } = error as NodeJS.ErrnoException & {
    errcode?: number;
  };
  return (
    code === "ERR_ACCESS_DENIED" ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "EROFS" ||
    errcode === 8 ||
    errcode === 14
  );
}

// Returns undefined when a read-only store keeps the orphan unpersisted.
async function persistCurrent(
  path: string,
  id: string,
): Promise<SessionRecord | undefined> {
  try {
    const current = await persistOrphan(path, id);
    if (current) return current;
    // A replacement session has its own lock and was not selected for persistence.
    // Its errors are not read-only failures of this persist, so they propagate.
    return readCurrentSession(path);
  } catch (error) {
    if (!readOnlyStore(error)) throw error;
  }
}

export async function readCurrentSession(
  path: string,
  persist: PersistOrphans = false,
): Promise<SessionRecord> {
  const { session, mcpServers } = await readCurrentSessionState(path, persist);
  if (mcpServers) privateServers.set(session, mcpServers);
  return session;
}

function shouldPersist(session: SessionRecord, persist: PersistOrphans) {
  return typeof persist === "function" ? persist(session) : persist;
}

function pendingRecovery(session: SessionRecord, persist: PersistOrphans) {
  return (
    isTerminal(session.status) &&
    session.eventWatermark !== undefined &&
    persist
  );
}

function recoveredRecord(
  record: StoredSession,
  session: SessionRecord,
): StoredSession {
  // A pruned request can be replaced while its old owner is being checked.
  const mcpServers =
    session.id === record.session.id
      ? record.mcpServers
      : privateServers.get(session);
  return { session, mcpServers };
}

export async function readCurrentSessionState(
  path: string,
  persist: PersistOrphans = false,
): Promise<StoredSession> {
  let contents = await readFile(path, "utf8");
  while (true) {
    const record: StoredSession = JSON.parse(contents);
    const orphan = await deriveOrphan(record);
    applyReadDefaults(orphan ?? record.session);
    if (!orphan && !pendingRecovery(record.session, persist)) return record;
    if (shouldPersist(record.session, persist)) {
      const current = await persistCurrent(path, record.session.id);
      if (current) return recoveredRecord(record, current);
    }
    const latest = await readFile(path, "utf8");
    if (latest === contents)
      return { ...record, session: orphan ?? record.session };
    contents = latest;
  }
}

export async function sessionWorkerIsGone(record: StoredSession) {
  return (
    ["completed", "failed", "interrupted"].includes(record.session.status) ||
    !!(await deriveOrphan(record))
  );
}

export async function permissionWorkerIsGone(
  id: string,
  caller: CallerIdentity,
  dispatcher: string | null,
) {
  const directory = sessionsDirectory();
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    const { name } = entry;
    if (
      !entry.isFile() ||
      (name !== `${id}.json` && !/^request-[\da-f]{64}\.json$/.test(name))
    )
      continue;
    try {
      const record: StoredSession = JSON.parse(
        await readFile(join(directory, name), "utf8"),
      );
      const session = record?.session;
      if (
        session?.id === id &&
        session.caller?.host === caller.host &&
        session.caller.conversationId === caller.conversationId &&
        session.dispatcher === dispatcher &&
        sessionRecordName(session) === name
      )
        return await sessionWorkerIsGone(record);
    } catch {
      // Missing or unreadable records cannot establish that the worker is gone.
    }
  }
  return false;
}

export async function listSessions(
  persist: PersistOrphans = false,
): Promise<SessionWithQuestions[]> {
  const directory = sessionsDirectory();
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: SessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    try {
      sessions.push(await readCurrentSession(path, persist));
    } catch (error) {
      // A concurrent prune can remove a terminal record after readdir.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return sessions.sort(
    (a, b) =>
      b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id),
  );
}
