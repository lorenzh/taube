import { expect, test } from "bun:test";
import { probeCaller, relayCallerEnv, resolveCaller } from "../src/caller.ts";

test("caller forwarding keeps only nonempty caller signals", () => {
  const signals = {
    TAUBE_INHERITED_CALLER_SIGNALS: "{}",
    TAUBE_DISPATCHER: "example",
    CODEX_THREAD_ID: "thread",
    CODEX_TOOL_CALL_ID: "call",
    CLAUDE_CODE_SESSION_ID: "session",
    CLAUDECODE: "1",
    CLAUDE_CODE_CHILD_SESSION: "child",
    GROK_SESSION_ID: "grok",
    GROK_HOOK_EVENT: "stop",
    GROK_EVENT: "done",
  };
  expect(relayCallerEnv({ ...signals, UNRELATED: "ignored" })).toEqual(signals);
  expect(
    relayCallerEnv({ CODEX_THREAD_ID: "", GROK_EVENT: undefined }),
  ).toEqual({});
});

test("missing IDs and conflicting host evidence leave the caller unknown", () => {
  for (const env of [
    { CODEX_THREAD_ID: " ", TAUBE_DISPATCHER: "codex:made-up" },
    { CODEX_THREAD_ID: "outer", CLAUDE_CODE_SESSION_ID: "inner" },
    { CODEX_THREAD_ID: "outer", CLAUDECODE: "1" },
    { CLAUDE_CODE_SESSION_ID: "outer", CODEX_TOOL_CALL_ID: "call" },
    { CODEX_THREAD_ID: "outer", GROK_HOOK_EVENT: "session_start" },
    { GROK_SESSION_ID: "outer", CLAUDE_CODE_CHILD_SESSION: "1" },
    { GROK_WORKSPACE_ROOT: "/workspace", GROK_AGENT_ID: "installation" },
  ])
    expect(probeCaller(env)).toEqual({
      source: "unknown",
      host: null,
      conversationId: null,
    });
});

test("a Grok hook can supply the native session ID", () => {
  for (const hook of [{ GROK_HOOK_EVENT: "stop" }, { GROK_EVENT: "done" }]) {
    expect(
      resolveCaller({ ...hook, GROK_SESSION_ID: " grok-session " }),
    ).toEqual({
      host: "grok",
      conversationId: "grok-session",
      source: "detected",
    });
  }
});

test("the complete pair supplies an unknown caller and only confirms a detected caller", () => {
  const flags = {
    "caller-harness": [" claude "],
    "caller-session-id": [" native-id "],
  };
  const identity = { host: "claude", conversationId: "native-id" } as const;
  expect(resolveCaller({}, flags)).toEqual({ ...identity, source: "provided" });
  expect(resolveCaller({ CLAUDE_CODE_SESSION_ID: "native-id" }, flags)).toEqual(
    { ...identity, source: "detected" },
  );
  for (const env of [
    { CODEX_THREAD_ID: "native-id" },
    { CLAUDE_CODE_SESSION_ID: "different" },
  ]) {
    expect(() => resolveCaller(env, flags)).toThrow(
      "conflicts with the detected caller",
    );
  }
});

test("partial, blank, unsupported and repeated fallback values are rejected even with a detected caller", () => {
  for (const [harness, id, message] of [
    [undefined, ["native"], "together"],
    [["codex"], undefined, "together"],
    [[" \t"], ["native"], "nonblank"],
    [["codex"], ["  "], "nonblank"],
    [["bad:scope"], ["native"], "Use only ASCII"],
    [["claude", "codex"], ["native"], "exactly once"],
    [["codex"], ["wrong", "native"], "exactly once"],
  ] as const) {
    const flags = {
      "caller-harness": harness && [...harness],
      "caller-session-id": id && [...id],
    };
    expect(() => resolveCaller({ CODEX_THREAD_ID: "native" }, flags)).toThrow(
      message,
    );
  }
});

test.each([
  [{}, "caller_required"],
  [{ CLAUDECODE: "1" }, "caller_required"],
  [{ CODEX_THREAD_ID: "outer", CLAUDECODE: "1" }, "caller_ambiguous"],
  [
    { GROK_SESSION_ID: "candidate", TAUBE_INHERITED_CALLER_SIGNALS: "{" },
    "caller_ambiguous",
  ],
] as const)("strict resolution classifies %j as %s", (env, code) => {
  expect(() => resolveCaller(env)).toThrow(expect.objectContaining({ code }));
  expect(
    resolveCaller(env, {
      "caller-harness": ["opencode"],
      "caller-session-id": ["opaque:conversation/1"],
    }),
  ).toEqual({
    host: "opencode",
    conversationId: "opaque:conversation/1",
    source: "provided",
  });
});
