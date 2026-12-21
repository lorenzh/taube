import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CallerError,
  type CallerFlags,
  callerDispatcher,
  callerOptions,
  currentDispatcher,
  parseCallerFlags,
  resolveCaller,
} from "./caller.ts";
import type {
  DispatchDefaults,
  PermissionMode,
  ResolvedCaller,
  SessionEvent,
  SessionRecord,
} from "./contract.ts";
import type { DirectOptions } from "./direct-session.ts";
import {
  type FollowUpSource,
  followUpSourceSnapshot,
  readRequestRegistration,
} from "./dispatch/request-receipt.ts";
import { effectiveDefaults, readConfig } from "./dispatch-defaults.ts";
import { DispatchError, requestConflict } from "./dispatch-error.ts";
import { loadGroup, selectMembers } from "./groups.ts";
import { taubeChildEnv } from "./home.ts";
import {
  parseAllowances,
  parseEditMode,
  parsePermissionMode,
  permissionModeOptions,
} from "./permission.ts";
import { promptSource, readPrompt } from "./prompt.ts";
import { canonical } from "./registry-overlay.ts";
import type { RemoteRequest } from "./remote-cli.ts";
import {
  compactSession,
  defaultInterruptTimeoutMs,
  FollowUpNotAccepted,
  FollowUpReceiptUnknown,
  type InterruptActor,
  type InterruptReply,
  InterruptUnsupported,
  interruptCleanupMs,
  interruptSession,
  SessionChannelUnreachable,
  sendSessionMessage,
  stopSession,
} from "./session-channel.ts";
import { forceRelease, queueTimeout } from "./session-queue.ts";
import { watchSessions } from "./session-watch.ts";
import {
  type DispatchProvenance,
  findSessionByRequestId,
  isActive,
  isTerminal,
  listSessions,
  matchesAliasScope,
  matchesStatus,
  parseOrigin,
  persistOrphan,
  publicSession,
  type SessionWithQuestions,
  sessionRecordPath,
} from "./sessions.ts";
import { exitCodes } from "./shared/exit-codes.ts";
import type { Target } from "./targets.ts";
import { modeFailure, workflowModeEnvelope } from "./workflow/modes.ts";
import { repositoryGit, repositoryRoot } from "./worktrees/repository-git.ts";

export function findDispatcherProject(cwd: string): Promise<string> {
  if (repositoryRoot(cwd)) {
    return repositoryGit(cwd, ["rev-parse", "--show-toplevel"], {
      signal: AbortSignal.timeout(1000),
    }).then(
      (stdout) => stdout.trimEnd() || cwd,
      () => cwd,
    );
  }
  const env = taubeChildEnv();
  // Discover the repository from the invocation directory.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  return new Promise((resolve) => {
    execFile(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd, env, timeout: 1000 },
      (error, stdout) => {
        const root = stdout.replace(/\n$/, "");
        resolve(!error && isAbsolute(root) ? root : cwd);
      },
    );
  });
}

async function localProject(cwd: string) {
  for (let path = cwd; ; path = dirname(path)) {
    if (
      await stat(join(path, ".git")).then(
        (s) => s.isFile() || s.isDirectory(),
        () => false,
      )
    )
      return path;
    if (dirname(path) === path) return cwd;
  }
}

export async function dispatchProvenance(
  caller: ResolvedCaller,
  offline = false,
) {
  const dispatcherCwd = process.cwd();
  return {
    caller,
    dispatcherCwd,
    dispatcherProject: await (offline ? localProject : findDispatcherProject)(
      dispatcherCwd,
    ),
  };
}

// Offline alias lookup is provisional. Use Git's actual project boundary
// before writing a session or sending a prompt to an existing alias.
export async function confirmedProject(
  provisional: DispatchProvenance,
  byAlias: boolean,
) {
  const actual = await dispatchProvenance(provisional.caller);
  if (byAlias && actual.dispatcherProject !== provisional.dispatcherProject)
    throw new Error(
      "Cannot verify the installed-only alias in the selected Git project. Use a session ID.",
    );
  return actual;
}

// A replayable request is scoped to a dispatcher even when the harness
// supplies none. Every producer and reader of that scope uses this helper.
export function replayDispatcher(
  explicit: string | undefined,
  caller: ResolvedCaller,
) {
  return currentDispatcher(explicit, caller) ?? callerDispatcher(caller);
}

export function printPreflightFailure(
  error: unknown,
  errorCode?: string,
  fix?: { message: string; command: string | null } | null,
  hosts?: readonly { name: string; reason: string; fix: unknown }[],
) {
  let failure: { code: string } | undefined;
  if (error instanceof CallerError) failure = { code: error.code };
  if (error instanceof DispatchError) failure = error.failure;
  console.log(
    JSON.stringify({
      sessionId: null,
      promptDelivered: error instanceof FollowUpReceiptUnknown ? null : false,
      resultFile: null,
      resultFileSource: null,
      reportedModelSource: "unavailable",
      status: "failed",
      exitCode: exitCodes.failure,
      error: error instanceof Error ? error.message : String(error),
      fix,
      hosts,
      failure,
      errorCode: failure?.code ?? errorCode ?? "preflight_failed",
      text: "",
    }),
  );
}

const scopeOptions = {
  dispatcher: { type: "string" },
  mine: { type: "boolean" },
  all: { type: "boolean" },
} as const;

type DispatcherFlags = {
  dispatcher?: string;
  mine?: boolean;
  all?: boolean;
};

export function sessionScope(
  values: DispatcherFlags,
  caller?: ResolvedCaller,
  named = false,
) {
  if (
    [values.mine, values.all, values.dispatcher !== undefined].filter(Boolean)
      .length > 1
  )
    throw new Error("Choose one of --mine, --dispatcher ID or --all.");
  const dispatcher = values.all
    ? null
    : currentDispatcher(values.dispatcher, caller);
  if (!values.all && dispatcher === null) {
    // A named dispatch scopes its request to the caller pair when the harness
    // supplies no dispatcher. Lookup by request ID resolves that same scope,
    // or the documented recovery path cannot find the run it registered.
    // Lookup by session ID or alias stays on the stricter diagnostic, which
    // names the remedy. Every command that accepts --request-id passes
    // `named` so that send, stop, compact, interrupt, resume, continue,
    // turns, watch and wait all reach the same registration.
    const pair = named ? detectedCallerPair(caller) : undefined;
    if (pair) return pair;
    throw new Error(
      "Could not identify the current dispatcher. Use --dispatcher ID to select a dispatcher or --all to include every dispatcher.",
    );
  }
  return dispatcher;
}

function detectedCallerPair(caller?: ResolvedCaller) {
  const detected = caller ?? resolveDetectedCaller();
  return detected?.host ? callerDispatcher(detected) : undefined;
}

function resolveDetectedCaller() {
  try {
    return resolveCaller(process.env);
  } catch {
    // An unidentifiable caller leaves the dispatcher diagnostic in place.
    return undefined;
  }
}

function readScope(values: DispatcherFlags & CallerFlags, named = false) {
  const identity = parseCallerFlags(values);
  if (!identity) return { dispatcher: sessionScope(values, undefined, named) };
  if (values.mine || values.all || values.dispatcher !== undefined)
    throw new Error(
      "Choose one scope: the caller pair, --mine, --dispatcher ID or --all.",
    );
  const { host, conversationId } = identity;
  const legacyDispatcher = callerDispatcher(identity);
  return {
    dispatcher: null,
    matchesCaller(session: SessionRecord) {
      if (!Object.hasOwn(session, "caller"))
        return session.dispatcher === legacyDispatcher;
      const { caller } = session;
      return (
        (caller?.source === "detected" || caller?.source === "provided") &&
        caller.host === host &&
        caller.conversationId === conversationId
      );
    },
  };
}

async function resolveSession(
  dispatcher: string | null,
  id: string | undefined,
  requestId: string | undefined,
  matchesCaller?: (session: SessionRecord) => boolean,
  flags: DispatcherFlags & CallerFlags = {},
  command?: "compact" | "resume" | "continue",
) {
  if (requestId !== undefined && !requestId.trim())
    throw new Error("--request-id needs a non-empty value");
  const stored = await listSessions();
  const sessions = matchesCaller ? stored.filter(matchesCaller) : stored;
  const session =
    requestId === undefined
      ? sessions.find(
          (entry) =>
            entry.id === id &&
            (dispatcher === null || entry.dispatcher === dispatcher),
        )
      : findSessionByRequestId(sessions, requestId, dispatcher);
  if (!session && requestId !== undefined) {
    await requestAliasHint(flags, command)(stored, requestId);
  }
  if (!session)
    throw new Error(
      `Session ${requestId ?? id} was not found in the selected scope.`,
    );
  return session;
}

export async function runDispatch(
  target: Target,
  options: DirectOptions,
  detachedEntry?: string,
) {
  if (detachedEntry) {
    const { dispatchDetached } = await import("./detach.ts");
    try {
      return await dispatchDetached(detachedEntry, target, options);
    } catch (error) {
      if (!isRequestConflict(error)) throw error;
      return printRequestConflict(error);
    }
  }
  const { runDirectAcp } = await import("./direct-acp.ts");
  return runDirectAcp(target, options);
}

function printRequestConflict(error: DispatchError) {
  printPreflightFailure(error);
  console.error(`taube: ${error.message}`);
  return exitCodes.failure;
}

function isRequestConflict(error: unknown): error is DispatchError {
  return (
    error instanceof DispatchError &&
    [
      "request_id_conflict",
      "request_id_legacy",
      "receiver_home_unverified",
      "request_start_uncertain",
    ].includes(error.failure.code)
  );
}

type FollowUpOptions = {
  exactRun?: boolean;
  installedOnly?: boolean;
  byAlias?: boolean;
  relayResult?: boolean;
  remote?: boolean;
  remoteAnswers?: true;
  origin?: SessionRecord["origin"];
  outputSource?: "cli" | "defaults" | "builtin";
  queueTimeoutMs?: number;
  resultFile?: string;
  target?: Target;
  permissionMode?: PermissionMode;
  acceptEdits?: boolean;
  allowances?: string[];
  requestId?: string;
  sourceSelector?: string;
  replayBinding?: string;
  routeGeneration?: string;
  detachedEntry?: string;
};

async function resumeTarget(
  source: FollowUpSource,
  selectedTarget: Target | undefined,
  installedOnly?: boolean,
): Promise<Target> {
  const { findTarget, sessionTargetAliases } = await import("./targets.ts");
  async function sourceTarget(id: string) {
    try {
      return await findTarget(id, { tolerateBrokenReceipt: installedOnly });
    } catch (error) {
      if (!source.launcher) throw error;
    }
  }
  let target = selectedTarget ?? (await sourceTarget(source.target));
  if (
    !target ||
    (!selectedTarget &&
      source.targetId &&
      (target.registryId ?? target.id) !== source.targetId)
  ) {
    const id =
      source.targetId ?? canonical(source.target, await sessionTargetAliases());
    if (id !== source.target) target = await sourceTarget(id);
  }
  if (!target && source.launcher) {
    target = {
      id: source.target,
      registryId:
        source.targetId ??
        canonical(source.target, await sessionTargetAliases()),
      launcher: source.launcher.command,
    };
  }
  if (!target && installedOnly) {
    const { installedTarget } = await import("./installed-target.ts");
    return installedTarget(source.targetId ?? source.target, source.cwd);
  }
  if (!target) throw new Error(`Unknown source target: ${source.target}.`);
  return target;
}

function inheritedDefaults(
  source: FollowUpSource,
  target: Target,
  output: "text" | "json",
  { allowances, permissionMode, outputSource }: FollowUpOptions,
) {
  const goal = source.restoreFailed
    ? source.selection.requested
    : source.selection?.confirmed;
  const dispatchDefaults: DispatchDefaults =
    structuredClone(source.dispatchDefaults) ?? effectiveDefaults({}, target);
  Object.assign(dispatchDefaults.values, {
    model: goal?.model ?? null,
    effort: goal?.effort ?? null,
    sessionMode: source.sessionMode?.requested ?? null,
    mode: source.sessionMode?.requested ?? null,
    allow: allowances ?? source.allowances ?? [],
    permissionMode: permissionMode ?? source.permissionMode ?? "deny",
    output,
    // Follow-ups keep the source run's note setting, not the current config.
    interruptNote: source.interruptNote ?? true,
  });
  dispatchDefaults.sources.interruptNote ??= "builtin";
  dispatchDefaults.sources.output = outputSource ?? "builtin";
  if (permissionMode) dispatchDefaults.sources.permissionMode = "cli";
  if (allowances) dispatchDefaults.sources.allow = ["cli"];
  return dispatchDefaults;
}
async function installedResumeProvenance(
  source: FollowUpSource,
  target: Target,
  {
    provenance,
    byAlias,
    checked,
  }: {
    provenance: DispatchProvenance;
    byAlias: boolean;
    checked: boolean;
  },
) {
  if (!checked) {
    const { installedAdapter } = await import("./installed-target.ts");
    await installedAdapter(target, source.cwd, source.launcher);
  }
  return confirmedProject(provenance, byAlias);
}

async function runResumedSession(
  source: FollowUpSource,
  prompt: ReturnType<typeof promptSource>,
  output: "text" | "json",
  dispatcher: string | null,
  provenance: DispatchProvenance,
  {
    permissionMode,
    acceptEdits,
    allowances,
    outputSource,
    queueTimeoutMs,
    remote,
    remoteAnswers,
    origin,
    relayResult,
    target: selectedTarget,
    byAlias = false,
    installedOnly,
    resultFile,
    requestId,
    sourceSelector,
    replayBinding,
    routeGeneration,
    detachedEntry,
    exactRun,
  }: FollowUpOptions,
) {
  if (isActive(source.status))
    throw new Error("Cannot resume a running session.");
  if (typeof source.acpSessionId !== "string" || !source.acpSessionId.trim())
    throw new Error("The source has no ACP session ID.");
  if (!isAbsolute(source.cwd))
    throw new Error("The source has no absolute working directory.");
  const target = await resumeTarget(source, selectedTarget, installedOnly);
  if (installedOnly)
    provenance = await installedResumeProvenance(source, target, {
      provenance,
      byAlias,
      checked: !!workflowModeEnvelope(dispatcher, requestId),
    });
  const dispatchDefaults = inheritedDefaults(source, target, output, {
    allowances,
    permissionMode,
    outputSource,
  });
  checkRemoteMode(remote, dispatchDefaults.values.permissionMode);
  const snapshot = followUpSourceSnapshot(source, remote);
  return runDispatch(
    target,
    {
      requestId,
      origin,
      replayBinding,
      routeGeneration,
      followUp:
        sourceSelector === undefined
          ? undefined
          : {
              selector: sourceSelector,
              source: snapshot,
            },
      installedOnly,
      queueTimeoutMs,
      ...prompt,
      resultFile,
      relayResult,
      remote,
      remoteAnswers,
      output,
      acceptEdits: acceptEdits ?? source.acceptEdits,
      mode: source.sessionMode?.requested ?? undefined,
      dispatchDefaults,
      workflow: source.workflow,
      group: source.group,
      cwd: source.cwd,
      dispatcher,
      model: dispatchDefaults.values.model ?? undefined,
      effort: dispatchDefaults.values.effort ?? undefined,
      permissionMode: permissionMode ?? source.permissionMode,
      mcpServers: snapshot.mcpServers,
      allowances: allowances ?? source.allowances,
      interruptNote: source.interruptNote ?? true,
      ...provenance,
      resume: {
        setup: source.setup,
        worktree: source.worktree,
        sourceId: source.id,
        sourceTarget: source.target,
        sourceTargetId:
          source.launcher?.registryId === null
            ? undefined
            : (source.launcher?.registryId ?? source.targetId),
        sourceSelection: source.selection,
        selectionConfigIds: source.selectionConfigIds,
        acpSessionId: source.acpSessionId,
        sourceStatus: source.status,
        launcher: source.launcher,
      },
    },
    detachedEntry,
  ).catch((error) => {
    if (exactRun)
      throw new FollowUpReceiptUnknown(
        "Reply delivery is unknown. Check the conversation before sending again.",
      );
    throw error;
  });
}

function latestFollowUpSource(
  sessions: SessionRecord[],
  targetAliases: ReadonlyMap<string, string>,
  dispatcher: string | null,
  id: string,
  aliasScope?: DispatchProvenance,
  includeUnattached = false,
) {
  let source = sessions.find(
    (entry) =>
      entry.id === id &&
      entry.dispatcher === dispatcher &&
      (!aliasScope || matchesAliasScope(entry, aliasScope)),
  );
  if (!source)
    throw new Error(`Session ${id} was not found in the selected scope.`);

  const seen = new Set([source.id]);
  while (source.acpSessionId) {
    const next = nextRun(
      sessions,
      source,
      targetAliases,
      aliasScope,
      includeUnattached,
    );
    if (!next) break;
    if (seen.has(next.id))
      throw new Error("Cannot identify the latest run of this conversation.");
    if (
      next.dispatcher !== dispatcher ||
      (aliasScope && !matchesAliasScope(next, aliasScope))
    )
      throw new Error(
        "A newer continuation exists outside the selected scope.",
      );
    seen.add(next.id);
    source = next;
  }
  return source;
}

function nextRun(
  sessions: SessionRecord[],
  parent: SessionRecord,
  targetAliases: ReadonlyMap<string, string>,
  aliasScope: DispatchProvenance | undefined,
  includeUnattached: boolean,
) {
  const children = sessions.filter(
    (entry) =>
      entry.resumedFromSessionId === parent.id &&
      (entry.targetId ?? canonical(entry.target, targetAliases)) ===
        (parent.targetId ?? canonical(parent.target, targetAliases)),
  );
  const attached = children.filter(
    (entry) => entry.acpSessionId === parent.acpSessionId,
  );
  const loading = aliasScope
    ? children.find(
        (entry) => entry.acpSessionId === null && isActive(entry.status),
      )
    : undefined;
  // A live load can accept messages, and an attached retry supersedes failed loads.
  const next =
    loading ??
    attached[0] ??
    (includeUnattached
      ? children.find((entry) => entry.acpSessionId === null)
      : undefined);
  if (next && attached.length > 1)
    throw new Error("Cannot identify the latest run of this conversation.");
  return next;
}

function findAlias(
  sessions: SessionRecord[],
  alias: string,
  provenance: DispatchProvenance,
) {
  const matches = sessions.filter(
    (entry) =>
      entry.requestId === alias && matchesAliasScope(entry, provenance),
  );
  const scoped = matches.find(
    (entry) => entry.requestIdScope === "caller-project",
  );
  if (scoped) return scoped;
  if (matches.length > 1)
    throw new Error(
      `Alias ${alias} is ambiguous in this caller conversation and project.`,
    );
  return matches[0];
}

export async function findDispatchAlias(
  alias: string,
  provenance: DispatchProvenance,
) {
  return findAlias(await listSessions(), alias, provenance);
}

async function aliasSources(
  aliases: string[],
  flags: DispatcherFlags & CallerFlags,
) {
  if (aliases.some((alias) => !alias.trim()))
    throw new Error("--alias needs a non-empty name.");
  const caller = resolveCaller(process.env, flags);
  const dispatcher =
    flags.dispatcher !== undefined || flags.mine || flags.all
      ? sessionScope(flags, caller)
      : null;
  const provenance = await dispatchProvenance(caller);
  const sessions = await listSessions();
  const sources = aliases.map((alias) => {
    const source = findAlias(sessions, alias, provenance);
    if (!source || (dispatcher !== null && source.dispatcher !== dispatcher))
      throw new Error(
        `Alias ${JSON.stringify(alias)} was not found in the selected scope.`,
      );
    return source;
  });
  return { sources, sessions, provenance };
}

async function resolveAliases(
  aliases: string[],
  flags: DispatcherFlags & CallerFlags,
  includeUnattached = true,
) {
  const { sources, sessions, provenance } = await aliasSources(aliases, flags);
  const { sessionTargetAliases } = await import("./targets.ts");
  const targetAliases = await sessionTargetAliases();
  return sources.map((source) => {
    return latestFollowUpSource(
      sessions,
      targetAliases,
      source.dispatcher,
      source.id,
      provenance,
      includeUnattached,
    );
  });
}

function requestAliasHint(
  flags: DispatcherFlags & CallerFlags,
  command?: "compact" | "resume" | "continue",
) {
  let provenance: Promise<DispatchProvenance> | undefined;
  return async (sessions: SessionRecord[], requestId: string) => {
    if (
      !sessions.some(
        (session) =>
          session.requestId === requestId &&
          session.requestIdScope === "caller-project",
      )
    )
      return;

    let alias: SessionRecord | undefined;
    try {
      const caller = resolveCaller(process.env, flags);
      const dispatcher =
        flags.dispatcher !== undefined || flags.mine
          ? sessionScope(flags, caller)
          : null;
      provenance ??= dispatchProvenance(caller);
      alias = findAlias(sessions, requestId, await provenance);
      if (dispatcher !== null && alias?.dispatcher !== dispatcher) return;
    } catch {
      // The diagnostic is optional, including for permission-restricted readers.
      return;
    }
    if (alias?.requestIdScope !== "caller-project") return;
    const name = JSON.stringify(requestId);
    const suggestion = command
      ? `Use sessions turns --alias ${name} to find the session ID for sessions ${command}.`
      : `Use --alias ${name} to select this alias.`;
    throw new Error(`No request ID ${name}. ${suggestion}`);
  };
}

function rejectCallerOptions(flags: CallerFlags) {
  const option = Object.keys(callerOptions).find((key) =>
    Object.hasOwn(flags, key),
  );
  if (option) throw new Error(`Unknown option '--${option}'`);
}

function checkFollowUpTarget(
  source: FollowUpSource,
  target: Target | undefined,
  aliases: ReadonlyMap<string, string>,
  id: string,
) {
  if (target && !matchesFollowUpTarget(source, target, aliases))
    throw new Error(
      `Session ${id} uses ${source.target}, expected ${target.id}.`,
    );
}

function matchesFollowUpTarget(
  source: FollowUpSource,
  target: Target | undefined,
  aliases: ReadonlyMap<string, string>,
) {
  return (
    target === undefined ||
    (source.targetId ?? canonical(source.target, aliases)) ===
      (target.registryId ?? target.id)
  );
}

function checkRemoteMode(
  remote: boolean | undefined,
  mode: PermissionMode | undefined,
) {
  if (remote && mode === "caller")
    throw new Error("Remote dispatch requires --permission-mode deny.");
}
function checkQueuedFollowUp(
  source: FollowUpSource,
  {
    resultFile,
    relayResult,
    acceptEdits,
    allowances,
    requestId,
    permissionMode,
  }: FollowUpOptions & { byAlias: boolean },
) {
  if (acceptEdits !== undefined || allowances?.length === 0)
    throw new Error(
      "Cannot change edit mode or reset allowances for a running session.",
    );
  if (resultFile || relayResult)
    throw new Error(
      `Use sessions wait ${source.id} --result-file PATH for a queued follow-up.`,
    );
  if (
    allowances &&
    JSON.stringify(allowances) !== JSON.stringify(source.allowances ?? [])
  )
    throw new Error("Cannot change --allow for a running session.");
  if (requestId !== undefined)
    throw new Error(
      `A queued follow-up cannot claim --request-id. Use sessions wait ${source.id} to collect this run.`,
    );
  if (
    permissionMode !== undefined &&
    permissionMode !== (source.permissionMode ?? "deny")
  )
    throw new Error("Cannot change --permission-mode for a running session.");
}

// Returns 0 once the running session queued the prompt, or the ended run to resume.
async function queueFollowUp(
  source: FollowUpSource,
  prompt: string,
  options: FollowUpOptions & { byAlias: boolean },
  latest: (id: string) => Promise<FollowUpSource>,
): Promise<0 | FollowUpSource> {
  checkQueuedFollowUp(source, options);
  try {
    const messageId = await sendSessionMessage(source.id, prompt);
    console.log(
      JSON.stringify({ sessionId: source.id, status: "queued", messageId }),
    );
    return 0;
  } catch (error) {
    // A missing receipt is ambiguous. Only consider resume after a
    // definitive refusal and a fresh terminal record for the same run.
    if (!(error instanceof FollowUpNotAccepted)) throw error;
    const ended = await latest(source.id);
    if (ended.id !== source.id || isActive(ended.status)) throw error;
    return ended;
  }
}

function verifyReplyRun(source: SessionRecord, id: string, exactRun?: boolean) {
  if (exactRun && source.id !== id)
    throw new Error(
      "A newer run exists. Refresh the session and select it before replying.",
    );
  return source;
}

async function retrySource(
  id: string,
  scope: DispatchProvenance & { dispatcher: string | null; requestId?: string },
) {
  const prior = await readRequestRegistration(scope);
  if (!prior) return;
  const followUp = prior.requestRegistration.followUp;
  if (followUp?.selector !== id) throw requestConflict();
  return followUp.source;
}

function followUpFinder(context: {
  id: string;
  aliases: ReadonlyMap<string, string>;
  dispatcher: string | null;
  provenance: DispatchProvenance;
  options: FollowUpOptions;
}) {
  const { id, aliases, dispatcher, provenance, options } = context;
  const aliasScope = options.byAlias ? provenance : undefined;
  return async (sourceId: string) => {
    const sessions = await listSessions();
    if (
      options.detachedEntry &&
      options.requestId !== undefined &&
      options.replayBinding !== "classic"
    ) {
      const pinned = await retrySource(id, {
        ...provenance,
        dispatcher,
        requestId: options.requestId,
      });
      if (pinned) {
        if (!matchesFollowUpTarget(pinned, options.target, aliases))
          throw requestConflict();
        // The registration pins one run, so --exact-run has nothing to check.
        return pinned;
      }
    }
    return verifyReplyRun(
      latestFollowUpSource(
        sessions,
        aliases,
        dispatcher,
        sourceId,
        aliasScope,
        options.exactRun,
      ),
      id,
      options.exactRun,
    );
  };
}

function checkWorkflowResume(
  source: FollowUpSource,
  expected: string,
  checked: boolean,
) {
  if (!checked) return;
  if (source.id !== expected)
    throw modeFailure(
      `Workflow continuation ${expected} changed. Retry only after verifying the original conversation and launcher.`,
    );
  // The queued reply lacks the terminal delivery evidence a workflow requires.
  if (isActive(source.status))
    throw new Error(
      `Workflow continuation ${expected} requires a finished source runner. Wait for that runner to finish before continuing.`,
    );
}

// Queue behind a source that started another turn while stdin was read.
async function settledFollowUpSource(
  source: FollowUpSource,
  {
    prompt,
    options,
    latest,
    provenance,
  }: {
    prompt: string;
    options: FollowUpOptions & { byAlias: boolean };
    latest: (sourceId: string) => Promise<FollowUpSource>;
    provenance: DispatchProvenance;
  },
) {
  if (source.status === "queued") throw queuedHint(source);
  if (!isActive(source.status)) return source;
  if (options.installedOnly && options.byAlias)
    await confirmedProject(provenance, true);
  return await queueFollowUp(source, prompt, options, latest);
}

export async function dispatchToSession(
  id: string,
  promptInput: ReturnType<typeof promptSource>,
  output: "text" | "json",
  dispatcher: string | null,
  provenance: DispatchProvenance,
  options: FollowUpOptions & { byAlias: boolean },
) {
  try {
    const { target, byAlias } = options;
    if (dispatcher === null && !byAlias)
      throw new Error(
        "Could not identify the current dispatcher. Use --dispatcher ID.",
      );
    const { sessionTargetAliases } = await import("./targets.ts");
    const aliases = await sessionTargetAliases();
    const latest = followUpFinder({
      id,
      aliases,
      dispatcher,
      provenance,
      options,
    });
    const checkedWorkflow = !!workflowModeEnvelope(
      dispatcher,
      options.requestId,
    );
    const source = await latest(id);
    checkWorkflowResume(source, id, checkedWorkflow);
    checkFollowUpTarget(source, target, aliases, id);
    checkRemoteMode(
      options.remote,
      options.permissionMode ?? source.permissionMode,
    );
    if (source.status === "queued") throw queuedHint(source);
    // A checked continuation keeps the prompt unread until the child confirms
    // the resumed ACP conversation, so the workflow can still choose between
    // its opening and its focused follow-up message.
    if (checkedWorkflow)
      return await runResumedSession(
        source,
        promptInput,
        output,
        dispatcher,
        provenance,
        options,
      );
    const prompt = await readPrompt(promptInput);
    // The run can finish or be resumed while the caller writes to stdin.
    const settled = await settledFollowUpSource(await latest(source.id), {
      prompt,
      options,
      latest,
      provenance,
    });
    if (settled === 0) return 0;
    return await runResumedSession(
      settled,
      { prompt },
      output,
      dispatcher,
      provenance,
      { ...options, sourceSelector: id },
    );
  } catch (error) {
    return reportFollowUpFailure(error, output);
  }
}

function checkResumeStatus(
  source: SessionRecord,
  command: "resume" | "continue",
) {
  const sourceStatus = source.status;
  if (
    isActive(sourceStatus) ||
    (command === "resume" && sourceStatus !== "completed") ||
    (command === "continue" && sourceStatus === "completed")
  ) {
    const expected =
      command === "resume" ? "completed" : "failed or interrupted";
    throw new Error(
      `Session ${source.id} is ${sourceStatus}. Use sessions ${command} with a ${expected} session.`,
    );
  }
}

function reportFollowUpFailure(error: unknown, output: "text" | "json") {
  if (isRequestConflict(error)) return printRequestConflict(error);
  if (output === "json") printPreflightFailure(error);
  throw error;
}

function outputSource(flag?: string, configured?: string) {
  if (flag !== undefined) return "cli";
  return configured ? "defaults" : "builtin";
}
async function resumeSession(
  command: "resume" | "continue",
  args: string[],
  help: string,
  request?: RemoteRequest,
) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...callerOptions,
      dispatcher: scopeOptions.dispatcher,
      mine: scopeOptions.mine,
      "request-id": { type: "string", multiple: true },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      output: { type: "string" },
      "queue-timeout-ms": { type: "string" },
      ...permissionModeOptions,
      "installed-only": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  const defaults = request?.defaults ?? (await readConfig()).defaults;
  const output = values.output ?? defaults?.output ?? "text";
  if (output !== "text" && output !== "json")
    throw new Error("--output must be text or json.");
  try {
    const permissionMode = parsePermissionMode(values["permission-mode"]);
    const ids = values["request-id"] ?? [];
    if (positionals.length + ids.length !== 1 || positionals[0]?.trim() === "")
      throw new Error(
        `Usage: taube sessions ${command} (ID | --request-id NAME)`,
      );
    const prompt = promptSource(values.prompt, values["prompt-file"]);
    const caller = resolveCaller(process.env, values);
    if (values.mine && values.dispatcher !== undefined)
      throw new Error("Choose one of --mine or --dispatcher ID.");
    const dispatcher = ids.length
      ? replayDispatcher(values.dispatcher, caller)
      : currentDispatcher(values.dispatcher, caller);
    if (dispatcher === null)
      throw new Error(
        `Could not identify the current dispatcher. Use --dispatcher ID to ${command} a session.`,
      );
    const source = await resolveSession(
      dispatcher,
      positionals[0],
      ids[0],
      undefined,
      values,
      command,
    );
    checkResumeStatus(source, command);
    return await runResumedSession(
      source,
      prompt,
      output,
      dispatcher,
      await dispatchProvenance(caller, values["installed-only"]),
      {
        installedOnly: values["installed-only"],
        queueTimeoutMs: queueTimeout(values["queue-timeout-ms"]),
        permissionMode,
        remote: !!request?.defaults,
        origin: request?.origin,
        remoteAnswers: request?.remoteAnswers,
        acceptEdits: parseEditMode(values),
        allowances: parseAllowances(values.allow, values["no-allow"]),
        outputSource: outputSource(values.output, defaults?.output),
      },
    );
  } catch (error) {
    if (output === "json") printPreflightFailure(error);
    throw error;
  }
}

async function releaseTerminalSlots(session: SessionRecord) {
  await forceRelease(sessionRecordPath(session), session.id);
}
function commandArg(value: string) {
  return /^[a-zA-Z0-9_./:@+-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}

function commandOption(flag: string, value: string) {
  return `${flag}${value.startsWith("-") ? "=" : " "}${commandArg(value)}`;
}

function queuedHint(session: Pick<SessionRecord, "id">) {
  return new Error(
    `Session ${session.id} is queued.\nNext: taube sessions wait ${session.id} or taube sessions stop ${session.id}.`,
  );
}

function sendHint(session: SessionRecord, alias?: string) {
  let command = `taube dispatch ${commandArg(session.target)}`;
  if (session.dispatcher && session.acpSessionId?.trim()) {
    const action = session.status === "completed" ? "resume" : "continue";
    command = `taube sessions ${action} ${session.id} ${commandOption("--dispatcher", session.dispatcher)}`;
    if (alias !== undefined)
      command += ` or taube dispatch ${commandOption("--alias", alias)}`;
  }
  const hint = `Next: ${command}.`;
  return alias === undefined
    ? hint
    : `${hint}\nA follow-up started just now may not have registered yet; retry in a moment.`;
}

type ControlCommand = "send" | "compact" | "stop";

function parseControlArgs(command: ControlCommand, args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...scopeOptions,
      ...callerOptions,
      ...(command === "stop"
        ? {
            group: { type: "string" as const },
            force: { type: "boolean" as const },
          }
        : {}),
      ...(command === "send"
        ? {
            interrupt: { type: "boolean" as const },
            "discard-queued": { type: "boolean" as const },
            force: { type: "boolean" as const },
            "interrupt-timeout-ms": { type: "string" as const },
          }
        : {}),
      alias: { type: "string", multiple: true },
      "request-id": { type: "string", multiple: true },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

type ControlValues = ReturnType<typeof parseControlArgs>["values"];

type ControlSelectors = {
  id: string | undefined;
  positionals: string[];
  requestIds: string[];
  requestId: string | undefined;
  aliases: string[];
  alias: string | undefined;
};

async function stopGroup(
  group: string,
  values: ControlValues,
  { positionals, aliases, requestIds }: ControlSelectors,
) {
  if (positionals.length || aliases.length || requestIds.length)
    throw new Error("Use --group without other session selectors.");
  rejectCallerOptions(values);
  const claim = await loadGroup(sessionScope(values), group, values.all);
  const sessions = await Promise.all(
    selectMembers(claim, await listSessions()).map(async (s, i) => {
      if (!s)
        return {
          sessionId: claim.members[i].sessionId,
          status: "registering",
        };
      if ("registrationError" in s) return s;
      if (isTerminal(s.status)) {
        if (values.force) await releaseTerminalSlots(s);
        return { sessionId: s.id, status: s.status };
      }
      return stopRecord(s, !!values.force);
    }),
  );
  console.log(JSON.stringify({ sessions }));
  return 0;
}

function checkNoPrompt(command: ControlCommand, values: ControlValues) {
  if (
    command !== "send" &&
    (values.prompt !== undefined || values["prompt-file"] !== undefined)
  )
    throw new Error(`sessions ${command} takes no prompt.`);
}

function checkControlUsage(
  command: ControlCommand,
  { id, positionals, requestIds, requestId, aliases, alias }: ControlSelectors,
) {
  if (
    (command !== "send" && requestIds.length > 1) ||
    (command === "compact" && alias !== undefined) ||
    positionals.length + aliases.length + Number(requestId !== undefined) !==
      1 ||
    id?.trim() === ""
  )
    throw new Error(
      `Usage: taube sessions ${command} (ID | --request-id NAME${command === "compact" ? "" : " | --alias NAME"})${command === "send" ? " [--prompt TEXT | --prompt-file FILE]" : ""}`,
    );
}

async function controlTarget(
  command: ControlCommand,
  values: ControlValues,
  { id, requestId, aliases, alias }: ControlSelectors,
) {
  if (alias !== undefined)
    return (await resolveAliases(aliases, values, command !== "send"))[0];
  return resolveSession(
    sessionScope(values, undefined, requestId !== undefined),
    id,
    requestId,
    undefined,
    values,
    command === "compact" ? command : undefined,
  );
}

// Persists a lost owner before a stop. Returns undefined after it reported a
// session that is already terminal.
async function settleStop(session: SessionRecord, force: boolean) {
  if (
    session.failure?.code !== "owner_lost" &&
    !(force && isTerminal(session.status))
  )
    return session;
  const current = await persistOrphan(sessionRecordPath(session), session.id);
  if (!current) throw new Error(`Session ${session.id} no longer exists.`);
  if (!isTerminal(current.status)) return current;
  if (force) await releaseTerminalSlots(current);
  console.log(
    JSON.stringify({ sessionId: current.id, status: current.status }),
  );
  return undefined;
}

function terminalError(
  session: SessionRecord,
  command: ControlCommand,
  { id, requestId, alias }: ControlSelectors,
) {
  const message = `Session ${alias ?? requestId ?? id} is ${session.status}.`;
  return new Error(
    command === "send" ? `${message}\n${sendHint(session, alias)}` : message,
  );
}

const interruptUsage =
  "Usage: taube sessions send (ID | --request-id NAME | --alias NAME) --interrupt [--prompt TEXT | --prompt-file FILE] [--discard-queued] [--force] [--interrupt-timeout-ms MS]";
// The socket deadlines add setup and cleanup to the grace period.
const maxInterruptTimeoutMs = 2_147_483_647 - interruptCleanupMs - 10_000;

type InterruptCode =
  | "usage"
  | "not_found"
  | "not_running"
  | "not_owner"
  | "interrupt_pending"
  | "unsupported"
  | "outcome_unknown";

class InterruptFailure extends Error {
  readonly code: InterruptCode;
  constructor(code: InterruptCode, message: string) {
    super(message);
    this.code = code;
  }
}

// Runs a step and reports its failure with one interrupt error code.
async function step<T>(code: InterruptCode, operation: () => T | Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof InterruptFailure) throw error;
    throw new InterruptFailure(
      code,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function interruptTimeout(value?: string) {
  const timeout =
    queueTimeout(value, "--interrupt-timeout-ms") ?? defaultInterruptTimeoutMs;
  if (timeout > maxInterruptTimeoutMs)
    throw new Error(
      `--interrupt-timeout-ms must be at most ${maxInterruptTimeoutMs}.`,
    );
  return timeout;
}

function checkInterruptFlags(command: ControlCommand, values: ControlValues) {
  if (
    command === "send" &&
    !values.interrupt &&
    (values["discard-queued"] ||
      values.force ||
      values["interrupt-timeout-ms"] !== undefined)
  )
    throw new Error(
      "--discard-queued, --force and --interrupt-timeout-ms require --interrupt.",
    );
}

// The actor comes from the environment. --dispatcher and caller options
// only select the session.
function interruptActor(): InterruptActor {
  let caller: ResolvedCaller | undefined;
  try {
    caller = resolveCaller(process.env);
  } catch {
    caller = undefined;
  }
  const dispatcher = currentDispatcher(undefined, caller);
  return {
    dispatcher,
    ...(caller && {
      caller: { host: caller.host, conversationId: caller.conversationId },
    }),
  };
}

function checkInterruptOwner(
  session: SessionRecord,
  actor: InterruptActor,
  force: boolean,
) {
  if (session.dispatcher !== null && session.dispatcher === actor.dispatcher)
    return;
  if (!force)
    throw new InterruptFailure(
      "not_owner",
      session.dispatcher === null
        ? `Session ${session.id} has no owning dispatcher. Use --force to interrupt.`
        : `Session ${session.id} belongs to dispatcher ${session.dispatcher}. Use --force to interrupt.`,
    );
  // A dispatcher or a caller identity from the environment identifies the actor.
  if (actor.dispatcher === null && !actor.caller)
    throw new InterruptFailure(
      "not_owner",
      "Could not identify the interrupting dispatcher. Set TAUBE_DISPATCHER or run the command from a detected caller.",
    );
}

function checkInterruptTarget(
  session: SessionRecord,
  selectors: ControlSelectors,
) {
  if (session.status === "queued")
    throw new InterruptFailure("not_running", queuedHint(session).message);
  if (isTerminal(session.status))
    throw new InterruptFailure(
      "not_running",
      terminalError(session, "send", selectors).message,
    );
}

// A runner without an active channel may have finished meanwhile.
// Only an error that proves nothing was delivered may report the run's state.
async function unreachable(
  session: SessionRecord,
  selectors: ControlSelectors,
  error: unknown,
): Promise<never> {
  const undelivered =
    error instanceof InterruptUnsupported ||
    error instanceof SessionChannelUnreachable;
  if (!undelivered)
    throw new InterruptFailure(
      "outcome_unknown",
      error instanceof Error ? error.message : String(error),
    );
  const current = (await listSessions()).find((s) => s.id === session.id);
  if (current) checkInterruptTarget(current, selectors);
  throw new InterruptFailure(
    "unsupported",
    error instanceof InterruptUnsupported
      ? error.message
      : `Session ${session.id} has no interrupt channel.`,
  );
}

async function interruptRequest(
  session: SessionRecord,
  selectors: ControlSelectors,
  request: Parameters<typeof interruptSession>[1],
) {
  try {
    return await interruptSession(session.id, request);
  } catch (error) {
    return unreachable(session, selectors, error);
  }
}

async function runnerFailure(
  session: SessionRecord,
  selectors: ControlSelectors,
  reply: Extract<InterruptReply, { status: "error" }> | undefined,
): Promise<never> {
  const code = reply?.code ?? "not_running";
  if (code === "not_running") {
    const current = (await listSessions()).find((s) => s.id === session.id);
    if (current) checkInterruptTarget(current, selectors);
  }
  throw new InterruptFailure(
    code,
    reply?.message ?? `Session ${session.id} is not accepting interrupts.`,
  );
}

async function printInterrupt(
  session: SessionRecord,
  selectors: ControlSelectors,
  messageId: string,
  reply: InterruptReply | undefined,
) {
  if (!reply || reply.status === "error")
    return runnerFailure(session, selectors, reply);
  const receipt = { sessionId: session.id, messageId, ...reply };
  if (reply.status !== "forced_stop") {
    console.log(JSON.stringify(receipt));
    return 0;
  }
  console.log(
    JSON.stringify({
      ...receipt,
      next: `taube sessions continue ${session.id}`,
    }),
  );
  return exitCodes.forcedStop;
}

async function interruptTarget(
  values: ControlValues,
  selectors: ControlSelectors,
) {
  await step("usage", () => {
    const { id, positionals, aliases, requestId } = selectors;
    if (
      positionals.length + aliases.length + Number(requestId !== undefined) !==
        1 ||
      id?.trim() === ""
    )
      throw new Error(interruptUsage);
    if (selectors.alias === undefined) {
      rejectCallerOptions(values);
      sessionScope(values, undefined, requestId !== undefined);
    }
  });
  return step("not_found", () => controlTarget("send", values, selectors));
}

async function sendInterrupt(
  values: ControlValues,
  selectors: ControlSelectors,
) {
  let sessionId: string | null = null;
  try {
    const { source, timeoutMs } = await step("usage", () => ({
      source: promptSource(values.prompt, values["prompt-file"]),
      timeoutMs: interruptTimeout(
        values["interrupt-timeout-ms"] as string | undefined,
      ),
    }));
    const session = await interruptTarget(values, selectors);
    sessionId = session.id;
    checkInterruptTarget(session, selectors);
    const actor = interruptActor();
    checkInterruptOwner(session, actor, !!values.force);
    const text = await step("usage", () => readPrompt(source));
    const { messageId, reply } = await interruptRequest(session, selectors, {
      text,
      discardQueued: !!values["discard-queued"],
      timeoutMs,
      actor,
    });
    return await printInterrupt(session, selectors, messageId, reply);
  } catch (error) {
    return printInterruptFailure(
      sessionId,
      error instanceof InterruptFailure
        ? error
        : new InterruptFailure("outcome_unknown", String(error)),
    );
  }
}

function printInterruptFailure(
  sessionId: string | null,
  failure: InterruptFailure,
) {
  console.log(
    JSON.stringify({
      sessionId,
      status: "error",
      code: failure.code,
      message: failure.message,
    }),
  );
  console.error(`taube: ${failure.message}`);
  return 1;
}

// Argument errors of an interrupt use its JSON error line.
function parseControl(command: ControlCommand, args: string[]) {
  try {
    return parseControlArgs(command, args);
  } catch (error) {
    if (command !== "send" || !args.includes("--interrupt")) throw error;
    return new InterruptFailure(
      "usage",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function controlSelectors(
  values: ControlValues,
  positionals: string[],
): ControlSelectors {
  const requestIds = values["request-id"] ?? [];
  const aliases = values.alias ?? [];
  return {
    id: positionals[0],
    positionals,
    requestIds,
    requestId: requestIds.at(-1),
    aliases,
    alias: aliases[0],
  };
}

async function controlSession(
  command: ControlCommand,
  args: string[],
  help: string,
) {
  const parsed = parseControl(command, args);
  if (parsed instanceof InterruptFailure)
    return printInterruptFailure(null, parsed);
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(help);
    return 0;
  }
  const selectors = controlSelectors(values, positionals);
  if (command === "send" && values.interrupt)
    return sendInterrupt(values, selectors);
  checkInterruptFlags(command, values);
  checkNoPrompt(command, values);
  if (typeof values.group === "string")
    return stopGroup(values.group, values, selectors);
  checkControlUsage(command, selectors);
  const source = promptSource(values.prompt, values["prompt-file"]);
  if (selectors.alias === undefined) rejectCallerOptions(values);
  let session = await controlTarget(command, values, selectors);
  if (command === "stop") {
    const current = await settleStop(session, !!values.force);
    if (!current) return 0;
    session = current;
  }
  if (session.status === "queued" && command !== "stop")
    throw queuedHint(session);
  if (isTerminal(session.status))
    throw terminalError(session, command, selectors);
  if (command === "stop") {
    console.log(JSON.stringify(await stopRecord(session, !!values.force)));
    return 0;
  }
  const messageId =
    command === "compact"
      ? await compactSession(session.id)
      : await sendSessionMessage(session.id, await readPrompt(source));
  console.log(
    JSON.stringify({ sessionId: session.id, status: "queued", messageId }),
  );
  return 0;
}

export async function stopRecord(session: SessionRecord, force: boolean) {
  try {
    await stopSession(session.id);
  } catch (error) {
    if (!(error instanceof SessionChannelUnreachable)) throw error;
    const current = await persistOrphan(
      sessionRecordPath(session),
      session.id,
      force,
    );
    if (current?.failure?.code !== "owner_lost") throw error;
    if (force) await releaseTerminalSlots(current);
    return { sessionId: current.id, status: current.status };
  }
  return { sessionId: session.id, status: "stopping" };
}

async function streamEvents<T>(
  events: (signal: AbortSignal) => AsyncIterable<T>,
  format: (event: T) => string = JSON.stringify,
) {
  const controller = new AbortController();
  const close = () => controller.abort();
  const fail = (error: Error) => controller.abort(error);
  process.stdout.once("close", close);
  process.stdout.on("error", fail);
  try {
    for await (const event of events(controller.signal)) {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(`${format(event)}\n`, (error) =>
          error ? reject(error) : resolve(),
        );
      });
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException)?.code !== "EPIPE" &&
      !controller.signal.aborted
    )
      throw error;
  } finally {
    process.stdout.off("close", close);
    process.stdout.off("error", fail);
  }
  const reason = controller.signal.reason;
  if (
    reason instanceof Error &&
    reason.name !== "AbortError" &&
    (reason as NodeJS.ErrnoException).code !== "EPIPE"
  )
    throw reason;
  return 0;
}

async function showTurns(args: string[], help: string) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...scopeOptions,
      ...callerOptions,
      alias: { type: "string", multiple: true },
      "request-id": { type: "string", multiple: true },
      watch: { type: "boolean" },
      deltas: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (values.deltas && !values.watch)
    throw new Error("--deltas requires --watch.");
  const [id] = positionals;
  const requestIds = values["request-id"] ?? [];
  const aliases = values.alias ?? [];
  if (
    positionals.length + requestIds.length + aliases.length !== 1 ||
    (id !== undefined && !id.trim())
  )
    throw new Error(
      "Usage: taube sessions turns (ID | --request-id NAME | --alias NAME) [--watch [--deltas]] [--dispatcher ID | --mine | --all] [--caller-harness NAME --caller-session-id ID]",
    );
  const { dispatcher, matchesCaller } = aliases.length
    ? { dispatcher: null }
    : readScope(values, requestIds.length > 0);
  const session = aliases.length
    ? (await resolveAliases(aliases, values))[0]
    : await resolveSession(
        dispatcher,
        id,
        requestIds[0],
        matchesCaller,
        values,
      );
  const { turnHistory, turnDeltas } = await import("./turn-history.ts");
  return streamEvents<unknown>((signal) =>
    (values.deltas ? turnDeltas : turnHistory)(session, {
      watch: !!values.watch,
      signal,
      matchesCaller,
    }),
  );
}

function parseWaitArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...scopeOptions,
      ...callerOptions,
      alias: { type: "string", multiple: true },
      "request-id": { type: "string", multiple: true },
      "timeout-ms": { type: "string" },
      group: { type: "string" },
      any: { type: "boolean" },
      exact: { type: "boolean" },
      "exact-turn": { type: "string" },
      "until-question": { type: "boolean" },
      "include-attachments": { type: "boolean" },
      "result-file": { type: "string" },
      "result-dir": { type: "string" },
      "include-result": { type: "boolean" },
      "include-response": { type: "boolean" },
      "include-final-response": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}

type WaitValues = ReturnType<typeof parseWaitArgs>["values"];
type WaitOptions = Parameters<
  typeof import("./sessions-wait.ts").waitForSessions
>[0];

function checkResultFlags(values: WaitValues) {
  for (const flag of ["result-file", "result-dir"] as const) {
    if (values[flag] !== undefined && !values[flag].trim())
      throw new Error(`--${flag} needs a non-empty value`);
  }
  if (values["result-file"] && values["result-dir"])
    throw new Error("Choose one of --result-file or --result-dir.");
}

function aliasMatcher(
  aliasSelection: Awaited<ReturnType<typeof aliasSources>> | undefined,
  values: WaitValues,
): WaitOptions["matchesAlias"] {
  return (
    aliasSelection &&
    ((session, source) =>
      matchesAliasScope(session, aliasSelection.provenance) &&
      (values.all === true ||
        (values["caller-harness"] !== undefined &&
          !values.mine &&
          values.dispatcher === undefined) ||
        session.dispatcher === source.dispatcher))
  );
}

async function aliasIds(
  aliases: string[],
  aliasSelection: Awaited<ReturnType<typeof aliasSources>> | undefined,
  values: WaitValues,
) {
  if (aliasSelection) return aliasSelection.sources.map(({ id }) => id);
  if (!aliases.length) return [];
  return (await resolveAliases(aliases, values)).map(({ id }) => id);
}

function exactTurnNumber(values: WaitValues, positionals: string[]) {
  const value = values["exact-turn"] ?? "";
  if (
    positionals.length !== 1 ||
    !positionals[0].trim() ||
    values.alias?.length ||
    values["request-id"]?.length ||
    values.group !== undefined ||
    values.any ||
    values["result-file"] !== undefined ||
    values["result-dir"] !== undefined ||
    values["include-response"] ||
    values["include-final-response"]
  )
    throw new Error(
      "Usage: taube sessions wait ID --exact-turn N [--include-result] [--timeout-ms MS]",
    );
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error("--exact-turn must be a positive integer.");
  return number;
}

async function waitExactTurn(values: WaitValues, positionals: string[]) {
  const number = exactTurnNumber(values, positionals);
  const { dispatcher, matchesCaller } = readScope(values);
  const session = await resolveSession(
    dispatcher,
    positionals[0],
    undefined,
    matchesCaller,
    values,
  );
  const { waitForExactTurn } = await import("./sessions/wait-turn.ts");
  const result = await waitForExactTurn(session, number, {
    timeout: values["timeout-ms"],
    includeResult: values["include-result"],
  });
  console.log(JSON.stringify(result));
  return 0;
}

async function waitSessions(
  args: string[],
  help: string,
  remote?: RemoteRequest,
) {
  const { values, positionals } = parseWaitArgs(args);
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (
    values["until-question"] &&
    (values["exact-turn"] !== undefined ||
      values["result-file"] !== undefined ||
      values["result-dir"] !== undefined ||
      values["include-result"] ||
      values["include-response"] ||
      values["include-final-response"])
  )
    throw new Error(
      "--until-question cannot be combined with exact turn or result options.",
    );
  if (values["include-attachments"] && !values["until-question"])
    throw new Error("--include-attachments requires --until-question.");
  if (values["exact-turn"] !== undefined)
    return waitExactTurn(values, positionals);
  return waitSelected(values, positionals, remote?.singleResult ?? false);
}

async function waitSelected(
  values: WaitValues,
  positionals: string[],
  singleResult: boolean,
) {
  checkResultFlags(values);
  const { waitForSessions, waitForGroup } = await import("./sessions-wait.ts");
  const aliases = values.alias ?? [];
  const requestIds = values["request-id"] ?? [];
  const { dispatcher, matchesCaller } =
    aliases.length && !positionals.length && !requestIds.length
      ? { dispatcher: null }
      : readScope(values, requestIds.length > 0);
  const aliasSelection =
    aliases.length && !values.exact
      ? await aliasSources(aliases, values)
      : undefined;
  if (
    values.group !== undefined &&
    (aliases.length || positionals.length || requestIds.length)
  )
    throw new Error("Use --group without other session selectors.");
  const options: WaitOptions = {
    ids: positionals,
    requestIds,
    dispatcher,
    matchesCaller,
    exact: values.exact,
    matchesAlias: aliasMatcher(aliasSelection, values),
    aliasIds: await aliasIds(aliases, aliasSelection, values),
    onMissingRequest: requestIds.length ? requestAliasHint(values) : undefined,
    timeout: values["timeout-ms"],
    any: values.any,
    untilQuestion: values["until-question"],
    singleResult,
    resultFile: values["result-file"] && resolve(values["result-file"]),
    resultDir: values["result-dir"] && resolve(values["result-dir"]),
    includeResult: values["include-result"],
    includeResponse: values["include-response"],
    includeFinalResponse: values["include-final-response"],
  };
  return printWaitResult(values, options, { waitForSessions, waitForGroup });
}

async function printWaitResult(
  values: WaitValues,
  options: WaitOptions,
  {
    waitForSessions,
    waitForGroup,
  }: Pick<
    typeof import("./sessions-wait.ts"),
    "waitForSessions" | "waitForGroup"
  >,
) {
  try {
    const result =
      values.group === undefined
        ? await waitForSessions(options)
        : await waitForGroup(values.group, options);
    console.log(
      JSON.stringify(
        values["include-attachments"]
          ? await inlineWaitAttachments(result, values)
          : result,
      ),
    );
    return resultFileFailed(values, result.sessions) ? 1 : 0;
  } catch (error) {
    if (isRequestConflict(error)) return printRequestConflict(error);
    throw error;
  }
}

async function inlineWaitAttachments<T extends { sessions: object[] }>(
  result: T,
  flags: WaitValues,
) {
  const { readStoredAttachment } = await import("./sessions/attachments.ts");
  const groups = await Promise.all(
    result.sessions.map(async (summary) => {
      if (
        !("questionPending" in summary) ||
        !summary.questionPending ||
        !("id" in summary) ||
        typeof summary.id !== "string"
      )
        return { files: [] };
      const { session } = await authorizedQuestionSession(summary.id, flags);
      return {
        id: session.id,
        files:
          session.status === "running" && session.questionPending
            ? (session.questions?.at(-1)?.question.attachments ?? [])
            : [],
      };
    }),
  );
  const total = groups
    .flatMap(({ files }) => files)
    .reduce((sum, file) => sum + file.size, 0);
  const omit = total > 256 * 1024;
  const sessions = await Promise.all(
    result.sessions.map(async (session, index) => ({
      ...session,
      attachments: await Promise.all(
        groups[index].files.map(async (file) => {
          const id = groups[index].id;
          if (omit || !id) return file;
          const bytes = await readStoredAttachment(id, file.id);
          if (bytes.length !== file.size)
            throw new Error(
              "Stored attachment size does not match the question record.",
            );
          return { ...file, dataBase64: bytes.toString("base64") };
        }),
      ),
    })),
  );
  return {
    ...result,
    sessions,
    ...(omit && { attachmentsOmitted: "too_large" }),
  };
}

function resultFileFailed(values: WaitValues, sessions: object[]) {
  return (
    (values["result-file"] || values["result-dir"]) &&
    sessions.some((s) => "resultFileError" in s && s.resultFileError)
  );
}

async function prune(args: string[], help: string) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      ...scopeOptions,
      "older-than": { type: "string" },
      "max-bytes": { type: "string" },
      "remove-worktree": { type: "string" },
      "discard-commits": { type: "boolean" },
      apply: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  for (const name of [
    "older-than",
    "max-bytes",
    "dispatcher",
    "remove-worktree",
  ]) {
    if (tokens.filter((t) => t.kind === "option" && t.name === name).length > 1)
      throw new Error(`Use --${name} only once.`);
  }
  const { pruneSessions } = await import("./sessions-prune.ts");
  const result = await pruneSessions({
    dispatcher: sessionScope(values),
    olderThan: values["older-than"],
    maxBytes: values["max-bytes"],
    removeWorktree: values["remove-worktree"],
    discardCommits: values["discard-commits"],
    apply: !!values.apply,
  });
  console.log(JSON.stringify(result));
  return result.failedIds.length ? 1 : 0;
}

function parsePermissionArgs(list: boolean, args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...callerOptions,
      dispatcher: scopeOptions.dispatcher,
      ...(list ? { group: { type: "string" as const } } : {}),
      wait: { type: "boolean" },
      "include-action": { type: "boolean" },
      "report-finished": { type: "boolean" },
      option: { type: "string", multiple: true },
      cancel: { type: "boolean", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
}

type PermissionValues = ReturnType<typeof parsePermissionArgs>["values"];
type PermissionChannel = typeof import("./permission-channel.ts");
type PermissionScope = {
  values: PermissionValues;
  caller: ResolvedCaller;
  dispatcher: string | null;
  channel: PermissionChannel;
};

function checkPermissionUsage(
  list: boolean,
  values: PermissionValues,
  positionals: string[],
) {
  const choices = (values.option?.length ?? 0) + (values.cancel?.length ?? 0);
  if (
    (!list &&
      (values.wait || values["include-action"] || values["report-finished"])) ||
    positionals.length !== (list ? (values.group === undefined ? 1 : 0) : 2) ||
    choices !== (list ? 0 : 1)
  )
    throw new Error(
      "Use permissions ID or permission ID REQUEST_ID (--option OPTION_ID | --cancel).",
    );
}

function listAction(values: PermissionValues) {
  return values["include-action"] ? "list-actions" : "list";
}

async function memberRequests(
  s: ReturnType<typeof selectMembers>[number],
  label: string,
  { values, caller, dispatcher, channel }: PermissionScope,
) {
  if (
    !s ||
    "registrationError" in s ||
    s.status !== "running" ||
    s.permissionMode !== "caller"
  )
    return [];
  try {
    const result = (await channel.permissionCommand(s.id, caller, dispatcher, {
      action: listAction(values),
    })) as { requests: object[] };
    return result.requests.map((request) => ({
      ...request,
      sessionId: s.id,
      label,
      target: s.target,
      model:
        s.reportedModel ??
        s.selection.confirmed.model ??
        s.selection.requested.model,
      effort: s.selection.confirmed.effort,
    }));
  } catch (error) {
    if (error instanceof channel.PermissionChannelUnavailable) return [];
    throw error;
  }
}

async function listGroupPermissions(group: string, scope: PermissionScope) {
  const deadline = performance.now() + 15000;
  for (;;) {
    const claim = await loadGroup(scope.dispatcher, group);
    const sessions = selectMembers(claim, await listSessions());
    const requests = (
      await Promise.all(
        sessions.map((s, i) =>
          memberRequests(s, claim.members[i].label, scope),
        ),
      )
    ).flat();
    if (
      requests.length ||
      !scope.values.wait ||
      performance.now() >= deadline ||
      sessions.every((s) => s && isTerminal(s.status))
    ) {
      console.log(JSON.stringify({ requests }));
      return 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// Returns true once a closed channel proved that the session finished.
async function reportFinished(
  error: unknown,
  id: string,
  deadline: number,
  { values, caller, dispatcher, channel }: PermissionScope,
) {
  if (
    !(error instanceof channel.PermissionChannelUnavailable) ||
    !values["report-finished"]
  )
    throw error;
  const sessions = await listSessions().catch(() => []);
  const session = sessions.find(
    (entry) =>
      entry.id === id &&
      entry.dispatcher === dispatcher &&
      entry.caller?.host === caller.host &&
      entry.caller.conversationId === caller.conversationId,
  );
  if (session && matchesStatus(session, "finished")) {
    console.log(JSON.stringify({ finished: true }));
    return true;
  }
  // The channel can close before the worker records its final status.
  if (
    !values.wait ||
    session?.permissionMode !== "caller" ||
    performance.now() >= deadline
  )
    throw error;
  return false;
}

async function listPermissions(id: string, scope: PermissionScope) {
  const { values, caller, dispatcher, channel } = scope;
  // Stay within a foreground host tool call.
  const deadline = performance.now() + 15_000;
  while (true) {
    try {
      const result = (await channel.permissionCommand(id, caller, dispatcher, {
        action: listAction(values),
      })) as { requests: unknown[] };
      if (
        !values.wait ||
        result.requests.length ||
        performance.now() >= deadline
      ) {
        console.log(JSON.stringify(result));
        return 0;
      }
    } catch (error) {
      if (await reportFinished(error, id, deadline, scope)) return 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function sessionPermission(list: boolean, args: string[], help: string) {
  const { values, positionals } = parsePermissionArgs(list, args);
  if (values.help) {
    console.log(help);
    return 0;
  }
  checkPermissionUsage(list, values, positionals);
  const caller = resolveCaller(process.env, values);
  const dispatcher = currentDispatcher(values.dispatcher, caller);
  const channel = await import("./permission-channel.ts");
  const scope = { values, caller, dispatcher, channel };
  const [id, requestId] = positionals;
  if (typeof values.group === "string")
    return listGroupPermissions(values.group, scope);
  if (list) return listPermissions(id, scope);
  try {
    const result = await channel.permissionCommand(
      id,
      caller,
      dispatcher,
      values.option
        ? { action: "select", requestId, optionId: values.option[0] }
        : { action: "cancel", requestId },
    );
    console.log(JSON.stringify(result));
    return 0;
  } catch (error) {
    if (!(await staleAnswer(error, id, requestId, scope))) throw error;
    console.log(JSON.stringify({ error: "stale" }));
    console.error(`taube: ${new channel.PermissionStale(requestId).message}`);
    return 1;
  }
}

// A request that an interrupt cancelled stays stale after its broker closed.
async function staleAnswer(
  error: unknown,
  id: string,
  requestId: string,
  { caller, dispatcher, channel }: PermissionScope,
) {
  if (error instanceof channel.PermissionStale) return true;
  if (
    !(
      error instanceof channel.PermissionChannelUnavailable ||
      error instanceof channel.PermissionWorkerGone ||
      error instanceof channel.PermissionRequestUnknown
    )
  )
    return false;
  const session = (await listSessions().catch(() => [])).find(
    (entry) =>
      entry.id === id &&
      entry.dispatcher === dispatcher &&
      entry.caller?.host === caller.host &&
      entry.caller.conversationId === caller.conversationId,
  );
  if (!session) return false;
  const { readPermission } = await import("./turn-history.ts");
  const event = await readPermission(session, requestId).catch(() => undefined);
  return event?.decidedBy === "interrupt";
}

function sessionLine(session: SessionRecord, time: string) {
  const { selection, contextWindow } = session;
  const model =
    session.reportedModel ??
    selection?.confirmed?.model ??
    selection?.requested?.model;
  const effort = selection?.confirmed?.effort ?? selection?.requested?.effort;
  const context = contextWindow
    ? `${contextWindow.used ?? "-"}/${contextWindow.size ?? "-"}`
    : "-";
  const columns = [
    time,
    session.id?.slice(0, 8),
    session.requestId,
    session.target,
    session.status,
    `${model ?? "-"}/${effort ?? "-"}`,
    "ctx",
    context,
    ...(session.progress ? [session.progress.phase] : []),
    ...(session.questionPending ? ["question pending"] : []),
  ];
  const origin = parseOrigin(session.origin);
  if (origin) columns.push(origin.hostname);
  return columns
    .map((value) => value?.replace(/[\r\n\u2028\u2029]+/gu, " ") ?? "-")
    .join(" ");
}

function watchText(event: SessionEvent) {
  const time = new Date().toISOString();
  if (event.type === "status") return sessionLine(event.session, time);
  if (event.type !== "snapshot")
    return `${event.at} ${event.sessionId.slice(0, 8)} ${event.type.replaceAll("_", " ")}`;
  if (!event.sessions.length) return `${time} (no sessions)`;
  return event.sessions.map((session) => sessionLine(session, time)).join("\n");
}

type SessionsCommand = (
  args: string[],
  help: string,
  request?: RemoteRequest,
) => Promise<number>;

function questionsCommand(
  command: "questions" | "answer" | "attachment",
): SessionsCommand {
  return async (args, help) => {
    const { sessionQuestions } = await import(
      "./commands/session-questions.ts"
    );
    return sessionQuestions(command, args, help, authorizedQuestionSession);
  };
}

async function authorizedQuestionSession(
  id: string,
  flags: Parameters<typeof resolveCaller>[1] & { dispatcher?: string },
) {
  const session = await resolveSession(null, id, undefined);
  const caller = resolveCaller(process.env, flags);
  const dispatcher = currentDispatcher(flags.dispatcher, caller);
  if (session.workflow) {
    const { readManifest } = await import("./workflow-journal.ts");
    const { authorizedCaller } = await import("./workflow-permissions.ts");
    authorizedCaller(await readManifest(session.workflow.runId), flags);
  } else if (
    session.dispatcher !== dispatcher ||
    (session.caller &&
      session.caller.source !== "unknown" &&
      (session.caller.host !== caller.host ||
        session.caller.conversationId !== caller.conversationId))
  )
    throw new Error(
      "Caller tools require the session's initiating caller and dispatcher.",
    );
  const current: SessionWithQuestions =
    (await persistOrphan(sessionRecordPath(session), session.id)) ?? session;
  return {
    session: current,
    actor: {
      host: caller.host,
      conversationId: caller.conversationId,
      dispatcher: session.dispatcher,
    },
  };
}

async function pushResult(args: string[], help: string) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...scopeOptions,
      ...callerOptions,
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (positionals.length !== 1)
    throw new Error("Usage: taube sessions push ID [--host NAME]");
  const { dispatcher, matchesCaller } = readScope(values);
  const session = await resolveSession(
    dispatcher,
    positionals[0],
    undefined,
    matchesCaller,
    values,
  );
  const { retryPush } = await import("./worktrees/delivery.ts");
  const result = await retryPush(session);
  console.log(JSON.stringify(result));
  return result.errorCode ? 1 : 0;
}
const sessionsCommands = new Map<string, SessionsCommand>([
  ["push", pushResult],
  ["questions", questionsCommand("questions")],
  ["answer", questionsCommand("answer")],
  ["attachment", questionsCommand("attachment")],
  ["permissions", (args, help) => sessionPermission(true, args, help)],
  ["permission", (args, help) => sessionPermission(false, args, help)],
  ["resume", (args, help, d) => resumeSession("resume", args, help, d)],
  ["continue", (args, help, d) => resumeSession("continue", args, help, d)],
  ["prune", prune],
  ["turns", showTurns],
  ["send", (args, help) => controlSession("send", args, help)],
  ["compact", (args, help) => controlSession("compact", args, help)],
  ["stop", (args, help) => controlSession("stop", args, help)],
  ["wait", waitSessions],
]);

export function isSessionOperation(command: string | undefined) {
  return (
    command === undefined ||
    command === "list" ||
    command === "watch" ||
    sessionsCommands.has(command)
  );
}

export async function showSessions(
  args: string[],
  help: string,
  request?: RemoteRequest,
) {
  const command = sessionsCommands.get(args[0]);
  if (command) return command(args.slice(1), help, request);
  return listOrWatchSessions(args, help);
}

function parseSessionsArgs(watching: boolean, args: string[]) {
  const options = {
    ...scopeOptions,
    ...callerOptions,
    ...(!watching ? { group: { type: "string" as const } } : {}),
    alias: { type: "string", multiple: true },
    status: { type: "string" },
    output: { type: "string" },
    id: { type: "string" },
    "request-id": { type: "string" },
    once: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } as const;
  return parseArgs({ args, options });
}

type SessionsValues = ReturnType<typeof parseSessionsArgs>["values"];
type ListOptions = {
  dispatcher: string | null;
  matchesCaller?: (session: SessionRecord) => boolean;
  status: string | undefined;
  output: string;
};

const listStatuses = [
  "queued",
  "running",
  "finished",
  "completed",
  "failed",
  "interrupted",
];

function checkListFlags(values: SessionsValues, watching: boolean) {
  const aliases = values.alias ?? [];
  const output = values.output ?? "json";
  if (output !== "json" && output !== "text")
    throw new Error("--output must be text or json.");
  if (aliases.length && !watching)
    throw new Error(
      "Use --alias with sessions turns, wait, stop, send or watch.",
    );
  if (watching && !aliases.length) rejectCallerOptions(values);
  return { aliases, output };
}

function listScope(
  values: SessionsValues,
  watching: boolean,
  aliases: string[],
) {
  return watching
    ? {
        dispatcher: aliases.length
          ? null
          : sessionScope(values, undefined, values["request-id"] !== undefined),
        matchesCaller: undefined,
      }
    : readScope(values);
}

async function listOrWatchSessions(args: string[], help: string) {
  const watching = args[0] === "watch";
  const { values } = parseSessionsArgs(
    watching,
    watching || args[0] === "list" ? args.slice(1) : args,
  );
  if (values.help) {
    console.log(help);
    return 0;
  }
  const { aliases, output } = checkListFlags(values, watching);
  const { dispatcher, matchesCaller } = listScope(values, watching, aliases);
  const status = values.status;
  if (status !== undefined && !listStatuses.includes(status))
    throw new Error(`Choose a --status: ${listStatuses.join(", ")}.`);
  const options = { dispatcher, matchesCaller, status, output };
  if (watching) return watchCommand(values, aliases, options);
  if (values["request-id"] !== undefined)
    throw new Error(
      "Use --request-id with taube sessions send, compact, stop, resume, continue, turns, watch or wait.",
    );
  if (values.id !== undefined || values.once)
    throw new Error("Use --id and --once with taube sessions watch.");
  if (typeof values.group === "string") return listGroup(values.group, options);
  return listAll(options);
}

async function watchId(
  values: SessionsValues,
  aliases: string[],
  dispatcher: string | null,
) {
  const requestId = values["request-id"];
  if (aliases.length) return (await resolveAliases(aliases, values))[0].id;
  if (requestId === undefined) return values.id;
  return (
    await resolveSession(dispatcher, undefined, requestId, undefined, values)
  ).id;
}

async function watchCommand(
  values: SessionsValues,
  aliases: string[],
  { dispatcher, status, output }: ListOptions,
) {
  if (
    Number(values.id !== undefined) +
      Number(values["request-id"] !== undefined) +
      aliases.length >
    1
  )
    throw new Error(
      "Choose one of --id ID, --request-id NAME or --alias NAME.",
    );
  if (values.id !== undefined && !values.id.trim())
    throw new Error("--id needs a Taube session ID.");
  const id = await watchId(values, aliases, dispatcher);
  return streamEvents(
    (signal) =>
      watchSessions({
        persistOrphans: true,
        dispatcher,
        status,
        id,
        once: values.once,
        signal,
        exitOnFinish: values.id !== undefined,
      }),
    output === "text" ? watchText : undefined,
  );
}

async function listGroup(
  group: string,
  { dispatcher, matchesCaller, status, output }: ListOptions,
) {
  const records = await listSessions();
  const claim = await loadGroup(
    dispatcher,
    group,
    dispatcher === null,
    matchesCaller
      ? new Set(records.filter(matchesCaller).map((s) => s.id))
      : undefined,
  );
  const sessions = selectMembers(
    claim,
    await listSessions(),
    matchesCaller,
  ).filter(
    (s) =>
      s &&
      (!status ||
        (status === "finished" ? isTerminal(s.status) : s.status === status)),
  );
  if (output === "text") {
    for (const s of sessions)
      if (s)
        console.log(
          "registrationError" in s
            ? `${s.group.label} failed ${s.registrationError}`
            : sessionLine(s, s.startedAt),
        );
  } else
    console.log(
      JSON.stringify({
        sessions: sessions.map((session) =>
          session && "id" in session ? publicSession(session) : session,
        ),
      }),
    );
  return 0;
}

async function listAll({
  dispatcher,
  matchesCaller,
  status,
  output,
}: ListOptions) {
  const matching = (await listSessions()).filter((session) =>
    matchesStatus(session, status),
  );
  const sessions = matching.filter(
    (session) =>
      (dispatcher === null || session.dispatcher === dispatcher) &&
      (!matchesCaller || matchesCaller(session)),
  );
  const outOfScope =
    !sessions.length && (dispatcher !== null || matchesCaller)
      ? {
          sessions: matching.length,
          remote: matching.filter((session) => parseOrigin(session.origin))
            .length,
        }
      : undefined;
  if (output === "text") {
    const header = "TIME ID REQUEST TARGET STATUS MODEL/EFFORT CTX USED/SIZE";
    console.log(
      sessions.some((session) => parseOrigin(session.origin))
        ? `${header} ORIGIN`
        : header,
    );
    for (const session of sessions)
      console.log(sessionLine(session, session.startedAt));
  } else
    console.log(
      JSON.stringify(
        { sessions: sessions.map(publicSession), outOfScope },
        null,
        2,
      ),
    );
  if (outOfScope?.sessions) {
    const hint = `${outOfScope.sessions} sessions of other callers; taube sessions list --all shows them.`;
    if (output === "text") console.log(hint);
    else console.error(hint);
  }
  return 0;
}
