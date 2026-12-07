import { execFile } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CallerError,
  type CallerFlags,
  callerOptions,
  parseCallerFlags,
  type ResolvedCaller,
  resolveCaller,
} from "./caller.ts";
import type { DirectOptions } from "./direct-session.ts";
import { loadGroup, selectMembers } from "./groups.ts";
import { taubeChildEnv } from "./home.ts";
import {
  type PermissionMode,
  parseAllowances,
  parsePermissionMode,
  permissionModeOptions,
} from "./permission.ts";
import { promptSource, readPrompt } from "./prompt.ts";
import { canonical } from "./registry-overlay.ts";
import {
  compactSession,
  FollowUpNotAccepted,
  SessionChannelUnreachable,
  sendSessionMessage,
  stopSession,
} from "./session-channel.ts";
import { forceRelease, queueTimeout } from "./session-queue.ts";
import { type SessionEvent, watchSessions } from "./session-watch.ts";
import {
  type DispatchProvenance,
  findSessionByRequestId,
  isActive,
  isTerminal,
  listSessions,
  matchesAliasScope,
  matchesStatus,
  persistOrphan,
  type SessionRecord,
  sessionRecordPath,
} from "./sessions.ts";
import type { Target } from "./targets.ts";

function findDispatcherProject(cwd: string): Promise<string> {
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

export async function dispatchProvenance(caller: ResolvedCaller) {
  const dispatcherCwd = process.cwd();
  return {
    caller,
    dispatcherCwd,
    dispatcherProject: await findDispatcherProject(dispatcherCwd),
  };
}

export function currentDispatcher(
  explicit?: string,
  caller?: ResolvedCaller,
): string | null {
  if (explicit !== undefined) {
    if (!explicit.trim())
      throw new Error("--dispatcher needs a non-empty value");
    return explicit;
  }
  if (process.env.TAUBE_DISPATCHER?.trim()) return process.env.TAUBE_DISPATCHER;
  const codex = process.env.CODEX_THREAD_ID?.trim();
  const claude = process.env.CLAUDE_CODE_SESSION_ID?.trim();
  if (codex && !claude) return `codex:${codex}`;
  if (claude && !codex) return `claude:${claude}`;
  if (caller?.source === "provided")
    return `${caller.host}:${caller.conversationId}`;
  return null;
}

export function printPreflightFailure(error: unknown) {
  console.log(
    JSON.stringify({
      sessionId: null,
      resultFile: null,
      resultFileSource: null,
      reportedModelSource: "unavailable",
      status: "failed",
      exitCode: 1,
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof CallerError ? { errorCode: error.code } : {}),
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

function sessionScope(values: DispatcherFlags, caller?: ResolvedCaller) {
  if (
    [values.mine, values.all, values.dispatcher !== undefined].filter(Boolean)
      .length > 1
  )
    throw new Error("Choose one of --mine, --dispatcher ID or --all.");
  const dispatcher = values.all
    ? null
    : currentDispatcher(values.dispatcher, caller);
  if (!values.all && dispatcher === null)
    throw new Error(
      "Could not identify the current dispatcher. Use --dispatcher ID to select a dispatcher or --all to include every dispatcher.",
    );
  return dispatcher;
}

function readScope(values: DispatcherFlags & CallerFlags) {
  const identity = parseCallerFlags(values);
  if (!identity) return { dispatcher: sessionScope(values) };
  if (values.mine || values.all || values.dispatcher !== undefined)
    throw new Error(
      "Choose one scope: the caller pair, --mine, --dispatcher ID or --all.",
    );
  const { host, conversationId } = identity;
  const legacyDispatcher = `${host}:${conversationId}`;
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
    return dispatchDetached(detachedEntry, target, options);
  }
  const { runDirectAcp } = await import("./direct-acp.ts");
  return runDirectAcp(target, options);
}

type FollowUpOptions = {
  queueTimeoutMs?: number;
  resultFile?: string;
  target?: Target;
  permissionMode?: PermissionMode;
  allowances?: string[];
  requestId?: string;
  detachedEntry?: string;
};

async function runResumedSession(
  source: SessionRecord,
  prompt: ReturnType<typeof promptSource>,
  output: "text" | "json",
  dispatcher: string | null,
  provenance: DispatchProvenance,
  {
    permissionMode,
    allowances,
    queueTimeoutMs,
    target: selectedTarget,
    resultFile,
    requestId,
    detachedEntry,
  }: FollowUpOptions,
) {
  if (isActive(source.status))
    throw new Error("Cannot resume a running session.");
  if (typeof source.acpSessionId !== "string" || !source.acpSessionId.trim())
    throw new Error("The source has no ACP session ID.");
  if (!isAbsolute(source.cwd))
    throw new Error("The source has no absolute working directory.");
  const { findTarget, sessionTargetAliases } = await import("./targets.ts");
  async function sourceTarget(id: string) {
    try {
      return await findTarget(id);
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
  if (!target) throw new Error(`Unknown source target: ${source.target}.`);
  const goal = source.restoreFailed
    ? source.selection.requested
    : source.selection?.confirmed;
  return runDispatch(
    target,
    {
      requestId,
      queueTimeoutMs,
      ...prompt,
      resultFile,
      output,
      group: source.group,
      cwd: source.cwd,
      dispatcher,
      model: goal?.model ?? undefined,
      effort: goal?.effort ?? undefined,
      permissionMode: permissionMode ?? source.permissionMode,
      allowances: allowances ?? source.allowances,
      ...provenance,
      resume: {
        worktree: source.worktree,
        sourceId: source.id,
        sourceTarget: source.target,
        sourceSelection: source.selection,
        selectionConfigIds: source.selectionConfigIds,
        acpSessionId: source.acpSessionId,
        sourceStatus: source.status,
        launcher: source.launcher,
      },
    },
    detachedEntry,
  );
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
    const parent: SessionRecord = source;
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
    if (!next) break;
    if (attached.length > 1 || seen.has(next.id))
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

export async function dispatchToSession(
  id: string,
  promptInput: ReturnType<typeof promptSource>,
  output: "text" | "json",
  dispatcher: string | null,
  provenance: DispatchProvenance,
  options: FollowUpOptions & { byAlias: boolean },
) {
  try {
    const { target, byAlias, permissionMode, requestId } = options;
    if (dispatcher === null && !byAlias)
      throw new Error(
        "Could not identify the current dispatcher. Use --dispatcher ID.",
      );
    const aliasScope = byAlias ? provenance : undefined;
    const { sessionTargetAliases } = await import("./targets.ts");
    const aliases = await sessionTargetAliases();
    let source = latestFollowUpSource(
      await listSessions(),
      aliases,
      dispatcher,
      id,
      aliasScope,
    );
    if (
      target !== undefined &&
      (source.targetId ?? canonical(source.target, aliases)) !==
        (target.registryId ?? target.id)
    )
      throw new Error(
        `Session ${id} uses ${source.target}, expected ${target.id}.`,
      );
    if (source.status === "queued") throw queuedHint(source);
    const prompt = await readPrompt(promptInput);
    // The run can finish or be resumed while the caller writes to stdin.
    source = latestFollowUpSource(
      await listSessions(),
      aliases,
      dispatcher,
      source.id,
      aliasScope,
    );
    if (source.status === "queued") throw queuedHint(source);
    if (isActive(source.status)) {
      if (options.resultFile)
        throw new Error(
          `Use sessions wait ${source.id} --result-file PATH for a queued follow-up.`,
        );
      if (
        options.allowances &&
        JSON.stringify(options.allowances) !==
          JSON.stringify(source.allowances ?? [])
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
        throw new Error(
          "Cannot change --permission-mode for a running session.",
        );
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
        const ended = latestFollowUpSource(
          await listSessions(),
          aliases,
          dispatcher,
          source.id,
          aliasScope,
        );
        if (ended.id !== source.id || isActive(ended.status)) throw error;
        source = ended;
      }
    }
    return await runResumedSession(
      source,
      { prompt },
      output,
      dispatcher,
      provenance,
      options,
    );
  } catch (error) {
    if (output === "json") printPreflightFailure(error);
    throw error;
  }
}

async function resumeSession(
  command: "resume" | "continue",
  args: string[],
  help: string,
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
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  const output = values.output ?? "text";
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
    const dispatcher = currentDispatcher(values.dispatcher, caller);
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
    return await runResumedSession(
      source,
      prompt,
      output,
      dispatcher,
      await dispatchProvenance(caller),
      {
        queueTimeoutMs: queueTimeout(values["queue-timeout-ms"]),
        permissionMode,
        allowances: parseAllowances(values.allow),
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

function queuedHint(session: SessionRecord) {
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

async function controlSession(
  command: "send" | "compact" | "stop",
  args: string[],
  help: string,
) {
  const { values, positionals } = parseArgs({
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
      alias: { type: "string", multiple: true },
      "request-id": { type: "string", multiple: true },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  const [id] = positionals;
  const requestIds = values["request-id"] ?? [];
  const requestId = requestIds.at(-1);
  const aliases = values.alias ?? [];
  const [alias] = aliases;
  if (
    command !== "send" &&
    (values.prompt !== undefined || values["prompt-file"] !== undefined)
  )
    throw new Error(`sessions ${command} takes no prompt.`);
  if (typeof values.group === "string") {
    if (positionals.length || aliases.length || requestIds.length)
      throw new Error("Use --group without other session selectors.");
    rejectCallerOptions(values);
    const claim = await loadGroup(
      sessionScope(values),
      values.group,
      values.all,
    );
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
  const source = promptSource(values.prompt, values["prompt-file"]);
  if (alias === undefined) rejectCallerOptions(values);
  let session =
    alias === undefined
      ? await resolveSession(
          sessionScope(values),
          id,
          requestId,
          undefined,
          values,
          command === "compact" ? command : undefined,
        )
      : (await resolveAliases(aliases, values, command !== "send"))[0];
  if (
    command === "stop" &&
    (session.failure?.code === "owner_lost" ||
      (values.force && isTerminal(session.status)))
  ) {
    const current = await persistOrphan(sessionRecordPath(session), session.id);
    if (!current) throw new Error(`Session ${session.id} no longer exists.`);
    session = current;
    if (isTerminal(session.status)) {
      if (values.force) await releaseTerminalSlots(session);
      console.log(
        JSON.stringify({ sessionId: session.id, status: session.status }),
      );
      return 0;
    }
  }
  if (session.status === "queued" && command !== "stop")
    throw queuedHint(session);
  if (isTerminal(session.status)) {
    const message = `Session ${alias ?? requestId ?? id} is ${session.status}.`;
    throw new Error(
      command === "send" ? `${message}\n${sendHint(session, alias)}` : message,
    );
  }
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

async function stopRecord(session: SessionRecord, force: boolean) {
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
    : readScope(values);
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

async function waitSessions(args: string[], help: string) {
  const { values, positionals } = parseArgs({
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
      "result-file": { type: "string" },
      "result-dir": { type: "string" },
      "include-result": { type: "boolean" },
      "include-response": { type: "boolean" },
      "include-final-response": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  for (const flag of ["result-file", "result-dir"] as const) {
    if (values[flag] !== undefined && !values[flag].trim())
      throw new Error(`--${flag} needs a non-empty value`);
  }
  if (values["result-file"] && values["result-dir"])
    throw new Error("Choose one of --result-file or --result-dir.");
  const { waitForSessions, waitForGroup } = await import("./sessions-wait.ts");
  const aliases = values.alias ?? [];
  const requestIds = values["request-id"] ?? [];
  const { dispatcher, matchesCaller } =
    aliases.length && !positionals.length && !requestIds.length
      ? { dispatcher: null }
      : readScope(values);
  const aliasSelection =
    aliases.length && !values.exact
      ? await aliasSources(aliases, values)
      : undefined;
  if (
    values.group !== undefined &&
    (aliases.length || positionals.length || requestIds.length)
  )
    throw new Error("Use --group without other session selectors.");
  const options: Parameters<typeof waitForSessions>[0] = {
    ids: positionals,
    requestIds,
    dispatcher,
    matchesCaller,
    exact: values.exact,
    matchesAlias:
      aliasSelection &&
      ((session, source) =>
        matchesAliasScope(session, aliasSelection.provenance) &&
        (values.all === true ||
          (values["caller-harness"] !== undefined &&
            !values.mine &&
            values.dispatcher === undefined) ||
          session.dispatcher === source.dispatcher)),
    aliasIds: aliasSelection
      ? aliasSelection.sources.map(({ id }) => id)
      : aliases.length
        ? (await resolveAliases(aliases, values)).map(({ id }) => id)
        : [],
    onMissingRequest: requestIds.length ? requestAliasHint(values) : undefined,
    timeout: values["timeout-ms"],
    any: values.any,
    resultFile: values["result-file"] && resolve(values["result-file"]),
    resultDir: values["result-dir"] && resolve(values["result-dir"]),
    includeResult: values["include-result"],
    includeResponse: values["include-response"],
    includeFinalResponse: values["include-final-response"],
  };
  const result =
    values.group === undefined
      ? await waitForSessions(options)
      : await waitForGroup(values.group, options);
  console.log(JSON.stringify(result));
  return (values["result-file"] || values["result-dir"]) &&
    result.sessions.some((s) => "resultFileError" in s && s.resultFileError)
    ? 1
    : 0;
}

async function prune(args: string[], help: string) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      ...scopeOptions,
      "older-than": { type: "string" },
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
  for (const name of ["older-than", "dispatcher", "remove-worktree"]) {
    if (tokens.filter((t) => t.kind === "option" && t.name === name).length > 1)
      throw new Error(`Use --${name} only once.`);
  }
  const { pruneSessions } = await import("./sessions-prune.ts");
  const result = await pruneSessions({
    dispatcher: sessionScope(values),
    olderThan: values["older-than"],
    removeWorktree: values["remove-worktree"],
    discardCommits: values["discard-commits"],
    apply: !!values.apply,
  });
  console.log(JSON.stringify(result));
  return result.failedIds.length ? 1 : 0;
}

async function sessionPermission(list: boolean, args: string[], help: string) {
  const { values, positionals } = parseArgs({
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
  if (values.help) {
    console.log(help);
    return 0;
  }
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
  const caller = resolveCaller(process.env, values);
  const dispatcher = currentDispatcher(values.dispatcher, caller);
  const { permissionCommand, PermissionChannelUnavailable } = await import(
    "./permission-channel.ts"
  );
  const [id, requestId] = positionals;
  if (typeof values.group === "string") {
    const deadline = performance.now() + 15000;
    for (;;) {
      const claim = await loadGroup(dispatcher, values.group);
      const sessions = selectMembers(claim, await listSessions());
      const requests = (
        await Promise.all(
          sessions.map(async (s, i) => {
            if (
              !s ||
              "registrationError" in s ||
              s.status !== "running" ||
              s.permissionMode !== "caller"
            )
              return [];
            try {
              const result = (await permissionCommand(
                s.id,
                caller,
                dispatcher,
                { action: values["include-action"] ? "list-actions" : "list" },
              )) as { requests: object[] };
              return result.requests.map((request) => ({
                ...request,
                sessionId: s.id,
                label: claim.members[i].label,
                target: s.target,
                model:
                  s.reportedModel ??
                  s.selection.confirmed.model ??
                  s.selection.requested.model,
                effort: s.selection.confirmed.effort,
              }));
            } catch (error) {
              if (error instanceof PermissionChannelUnavailable) return [];
              throw error;
            }
          }),
        )
      ).flat();
      if (
        requests.length ||
        !values.wait ||
        performance.now() >= deadline ||
        sessions.every((s) => s && isTerminal(s.status))
      ) {
        console.log(JSON.stringify({ requests }));
        return 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (list) {
    // Stay within a foreground host tool call.
    const deadline = performance.now() + 15_000;
    while (true) {
      try {
        const result = (await permissionCommand(id, caller, dispatcher, {
          action: values["include-action"] ? "list-actions" : "list",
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
        if (
          !(error instanceof PermissionChannelUnavailable) ||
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
          return 0;
        }
        // The channel can close before the worker records its final status.
        if (
          !values.wait ||
          session?.permissionMode !== "caller" ||
          performance.now() >= deadline
        )
          throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  const result = await permissionCommand(
    id,
    caller,
    dispatcher,
    values.option
      ? { action: "select", requestId, optionId: values.option[0] }
      : { action: "cancel", requestId },
  );
  console.log(JSON.stringify(result));
  return 0;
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
  return [
    time,
    session.id?.slice(0, 8),
    session.requestId,
    session.target,
    session.status,
    `${model ?? "-"}/${effort ?? "-"}`,
    "ctx",
    context,
  ]
    .map((value) => value?.replace(/[\r\n\u2028\u2029]+/gu, " ") ?? "-")
    .join(" ");
}

function watchText(event: SessionEvent) {
  const time = new Date().toISOString();
  if (event.type === "status") return sessionLine(event.session, time);
  if (!event.sessions.length) return `${time} (no sessions)`;
  return event.sessions.map((session) => sessionLine(session, time)).join("\n");
}

export async function showSessions(args: string[], help: string) {
  if (args[0] === "permissions" || args[0] === "permission")
    return sessionPermission(args[0] === "permissions", args.slice(1), help);
  if (args[0] === "resume" || args[0] === "continue")
    return resumeSession(args[0], args.slice(1), help);
  if (args[0] === "prune") return prune(args.slice(1), help);
  if (args[0] === "turns") return showTurns(args.slice(1), help);
  if (args[0] === "send" || args[0] === "compact" || args[0] === "stop")
    return controlSession(args[0], args.slice(1), help);
  if (args[0] === "wait") return waitSessions(args.slice(1), help);
  const watching = args[0] === "watch";
  const sessionArgs = watching || args[0] === "list" ? args.slice(1) : args;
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
  const { values } = parseArgs({ args: sessionArgs, options });
  if (values.help) {
    console.log(help);
    return 0;
  }
  const aliases = values.alias ?? [];
  const output = values.output ?? "json";
  if (output !== "json" && output !== "text")
    throw new Error("--output must be text or json.");
  if (aliases.length && !watching)
    throw new Error(
      "Use --alias with sessions turns, wait, stop, send or watch.",
    );
  if (watching && !aliases.length) rejectCallerOptions(values);
  const { dispatcher, matchesCaller } = watching
    ? {
        dispatcher: aliases.length ? null : sessionScope(values),
        matchesCaller: undefined,
      }
    : readScope(values);
  const statuses = [
    "queued",
    "running",
    "finished",
    "completed",
    "failed",
    "interrupted",
  ];
  const status = values.status;
  if (status !== undefined && !statuses.includes(status))
    throw new Error(`Choose a --status: ${statuses.join(", ")}.`);
  const requestId = values["request-id"];
  if (watching) {
    if (
      Number(values.id !== undefined) +
        Number(requestId !== undefined) +
        aliases.length >
      1
    )
      throw new Error(
        "Choose one of --id ID, --request-id NAME or --alias NAME.",
      );
    if (values.id !== undefined && !values.id.trim())
      throw new Error("--id needs a Taube session ID.");
    const id = aliases.length
      ? (await resolveAliases(aliases, values))[0].id
      : requestId === undefined
        ? values.id
        : (
            await resolveSession(
              dispatcher,
              undefined,
              requestId,
              undefined,
              values,
            )
          ).id;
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
  if (requestId !== undefined)
    throw new Error(
      "Use --request-id with taube sessions send, compact, stop, resume, continue, turns, watch or wait.",
    );
  if (values.id !== undefined || values.once)
    throw new Error("Use --id and --once with taube sessions watch.");
  if (typeof values.group === "string") {
    const records = await listSessions();
    const claim = await loadGroup(
      dispatcher,
      values.group,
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
    } else console.log(JSON.stringify({ sessions }));
    return 0;
  }
  const sessions = (await listSessions()).filter(
    (session) =>
      (dispatcher === null || session.dispatcher === dispatcher) &&
      (!matchesCaller || matchesCaller(session)) &&
      matchesStatus(session, status),
  );
  if (output === "text") {
    console.log("TIME ID REQUEST TARGET STATUS MODEL/EFFORT CTX USED/SIZE");
    for (const session of sessions)
      console.log(sessionLine(session, session.startedAt));
  } else console.log(JSON.stringify({ sessions }, null, 2));
  return 0;
}
