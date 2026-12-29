import type {
  Caller,
  CallerIdentity,
  ResolvedCaller,
  UnknownCaller,
} from "./contract.ts";

// Only these conversation IDs and host markers participate in attribution.
function signals(env: NodeJS.ProcessEnv) {
  return {
    codex: env.CODEX_THREAD_ID?.trim(),
    codexTool: env.CODEX_TOOL_CALL_ID?.trim(),
    claude: env.CLAUDE_CODE_SESSION_ID?.trim(),
    claudeHost: env.CLAUDECODE === "1",
    claudeChild: env.CLAUDE_CODE_CHILD_SESSION === "1",
    grok: env.GROK_SESSION_ID?.trim(),
    grokHook: env.GROK_HOOK_EVENT?.trim(),
    grokNotification: env.GROK_EVENT?.trim(),
  };
}

const callerHosts = ["codex", "claude", "grok"] as const;

export const unknownCaller = {
  source: "unknown",
  host: null,
  conversationId: null,
} as const satisfies UnknownCaller;

const fallback =
  "Retry with --caller-harness NAME and --caller-session-id ID for this conversation.";

export class CallerError extends Error {
  readonly code:
    | "caller_required"
    | "caller_ambiguous"
    | "caller_conflict"
    | "caller_invalid";

  constructor(code: CallerError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export const callerOptions = {
  "caller-harness": { type: "string", multiple: true },
  "caller-session-id": { type: "string", multiple: true },
} as const;

export type CallerFlags = Partial<Record<keyof typeof callerOptions, string[]>>;

export function relayCallerEnv(source: NodeJS.ProcessEnv) {
  const env: Record<string, string> = {};
  for (const k of [
    "TAUBE_INHERITED_CALLER_SIGNALS",
    "TAUBE_DISPATCHER",
    "CODEX_THREAD_ID",
    "CODEX_TOOL_CALL_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "GROK_SESSION_ID",
    "GROK_HOOK_EVENT",
    "GROK_EVENT",
  ]) {
    const v = source[k];
    if (v) env[k] = v;
  }
  return env;
}

export function adapterCallerBaseline(env: NodeJS.ProcessEnv) {
  return JSON.stringify(signals(env));
}

function detectCaller(
  env: NodeJS.ProcessEnv,
): CallerIdentity | "caller_required" | "caller_ambiguous" {
  const current = signals(env);
  // An adapter inherits its launcher's environment. Only a new value can
  // identify a conversation inside that adapter, even for the same host.
  let inherited: Partial<typeof current> = {};
  if (env.TAUBE_INHERITED_CALLER_SIGNALS) {
    try {
      inherited = JSON.parse(env.TAUBE_INHERITED_CALLER_SIGNALS);
      if (
        !inherited ||
        typeof inherited !== "object" ||
        Array.isArray(inherited)
      )
        return "caller_ambiguous";
    } catch {
      return "caller_ambiguous";
    }
  }
  function fresh<K extends keyof typeof current>(key: K) {
    return current[key] === inherited[key] ? undefined : current[key];
  }
  const hosts = callerHosts.filter((host) => {
    if (fresh(host)) return true;
    if (host === "codex") return fresh("codexTool");
    if (host === "claude") return fresh("claudeHost") || fresh("claudeChild");
    return fresh("grokHook") || fresh("grokNotification");
  });
  if (hosts.length > 1) return "caller_ambiguous";
  const [host] = hosts;
  const conversationId = host && fresh(host);
  return conversationId ? { host, conversationId } : "caller_required";
}

export function probeCaller(env: NodeJS.ProcessEnv): Caller {
  const detected = detectCaller(env);
  return typeof detected === "string"
    ? unknownCaller
    : { ...detected, source: "detected" };
}

export function parseCallerFlags(
  flags: CallerFlags,
): CallerIdentity | undefined {
  const harnesses = flags["caller-harness"];
  const ids = flags["caller-session-id"];
  if (!harnesses && !ids) return undefined;
  if (harnesses?.length !== 1 || ids?.length !== 1)
    throw new CallerError(
      "caller_invalid",
      "Supply --caller-harness and --caller-session-id together, exactly once each.",
    );
  const host = harnesses[0].trim();
  const conversationId = ids[0].trim();
  if (!host || !conversationId)
    throw new CallerError(
      "caller_invalid",
      "--caller-harness and --caller-session-id both need nonblank values.",
    );
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(host))
    throw new CallerError(
      "caller_invalid",
      "Start --caller-harness with a letter or digit. Use only ASCII letters, digits, dots, underscores or hyphens.",
    );
  return { host, conversationId };
}

export function resolveCaller(
  env: NodeJS.ProcessEnv,
  flags: CallerFlags = {},
): ResolvedCaller {
  const detected = detectCaller(env);
  const provided = parseCallerFlags(flags);
  if (!provided) {
    if (typeof detected !== "string")
      return { ...detected, source: "detected" };
    const reason =
      detected === "caller_ambiguous"
        ? "Caller detection is ambiguous."
        : "Taube could not detect a caller conversation ID.";
    throw new CallerError(detected, `${reason} ${fallback}`);
  }
  if (typeof detected === "string") return { ...provided, source: "provided" };
  if (
    provided.host !== detected.host ||
    provided.conversationId !== detected.conversationId
  )
    throw new CallerError(
      "caller_conflict",
      "The supplied caller conflicts with the detected caller. Omit --caller-harness and --caller-session-id and retry. Run taube surfaces --caller to see the detected identity.",
    );
  return { ...detected, source: "detected" };
}

// The caller conversation is the dispatcher scope of a replayable request
// whose harness supplies none. One spelling keeps producers and readers equal.
export function callerDispatcher(caller: CallerIdentity) {
  return `${caller.host}:${caller.conversationId}`;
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
  if (caller?.source === "provided") return callerDispatcher(caller);
  return null;
}

export function callerEnv() {
  const env: Record<string, string> = {};
  for (const k of [
    "TAUBE_INHERITED_CALLER_SIGNALS",
    "TAUBE_DISPATCHER",
    "CODEX_THREAD_ID",
    "CODEX_TOOL_CALL_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "GROK_SESSION_ID",
    "GROK_HOOK_EVENT",
    "GROK_EVENT",
  ]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env;
}
