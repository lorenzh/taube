// Variables that a CLI test must never inherit from the process that runs the
// suite. Side-effect free so the `bun test` preload can import it.

// Caller attribution reads these variables (src/caller.ts). A CLI test that
// inherits them spawns a child that detects the parent session as its caller,
// which conflicts with an explicit --caller-harness / --caller-session-id.
export const callerSignalVars = [
  "CODEX_THREAD_ID",
  "CODEX_TOOL_CALL_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "GROK_SESSION_ID",
  "GROK_HOOK_EVENT",
  "GROK_EVENT",
  "TAUBE_INHERITED_CALLER_SIGNALS",
] as const;

// Node warns on stderr when a process exports both, which breaks every test
// that asserts an empty stderr.
export const colorVars = ["FORCE_COLOR", "NO_COLOR"] as const;

export const inheritedTestVars = [...callerSignalVars, ...colorVars];

// Maps names to `undefined` for a spawn environment that drops them.
export function unsetVars(names: readonly string[]) {
  return Object.fromEntries(names.map((name) => [name, undefined])) as Record<
    string,
    undefined
  >;
}
