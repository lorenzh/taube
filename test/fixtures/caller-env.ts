import "./offline-registry.ts";

// CLI tests choose their own launch environment, even inside another host.
export const noCaller = {
  CODEX_THREAD_ID: undefined,
  CODEX_TOOL_CALL_ID: undefined,
  CLAUDE_CODE_SESSION_ID: undefined,
  CLAUDECODE: undefined,
  CLAUDE_CODE_CHILD_SESSION: undefined,
  GROK_SESSION_ID: undefined,
  GROK_HOOK_EVENT: undefined,
  GROK_EVENT: undefined,
  TAUBE_INHERITED_CALLER_SIGNALS: undefined,
};

// A detected caller for CLI tests that exercise unrelated behavior.
export const detectedCallerEnv = { ...noCaller, GROK_SESSION_ID: "fixture" };
