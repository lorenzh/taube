import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionRecord as Session } from "../src/contract.ts";
import { detectedCallerEnv, noCaller } from "./fixtures/caller-env.ts";
import { unavailableCallerTools } from "./fixtures/caller-tools.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/agent.ts");
const node = Bun.which("node") ?? "node";
let home: string;
let workspace: string;
let stateHome: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-sessions-test-"));
  workspace = join(home, "workspace with spaces");
  stateHome = join(home, "state");
  await mkdir(workspace);
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv: [process.execPath, peer, "codex"] } },
    }),
  );
});
afterEach(() => rm(home, { recursive: true, force: true }));

function startCli(
  args: string[],
  input = "",
  env: Record<string, string> = {},
) {
  return Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      ...args,
    ],
    {
      env: {
        ...process.env,
        HOME: home,
        LOSOFT_TAUBE_HOME: stateHome,
        TAUBE_DISPATCHER: undefined,
        ...noCaller,
        ...env,
      },
      timeout: scaled(45_000),
      killSignal: "SIGKILL",
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

async function runCli(
  args: string[],
  input?: string,
  env?: Record<string, string>,
) {
  const child = startCli(args, input, env);
  const [status, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, out, err };
}

const dispatch = () => ["dispatch", "codex", "--cwd", workspace];

async function list(args: string[] = [], env?: Record<string, string>) {
  const { status, out, err } = await runCli(["sessions", ...args], "", env);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  const { sessions }: { sessions: Session[] } = JSON.parse(out);
  return sessions;
}

async function awaitPrompt(child: ReturnType<typeof startCli>) {
  const reader = child.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready");
  } finally {
    reader.releaseLock();
  }
}

async function readState(dir: string): Promise<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  const contents = await Promise.all(
    entries
      .filter((entry) => !(dir === stateHome && entry.name === "turns"))
      .map((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? readState(path) : readFile(path, "utf8");
      }),
  );
  return contents.join("\n");
}

test(
  "concurrent dispatchers see their own running sessions by default",
  async () => {
    const leftEnv = { TAUBE_DISPATCHER: "left", CODEX_THREAD_ID: "unused" };
    const rightEnv = { CODEX_THREAD_ID: "right" };
    const rightDispatcher = "codex:right";
    const left = startCli(dispatch(), "wait", leftEnv);
    const right = startCli(dispatch(), "wait", rightEnv);
    let running: Session[] = [];
    try {
      await Promise.all([awaitPrompt(left), awaitPrompt(right)]);
      const [
        leftSessions,
        rightSessions,
        leftRunning,
        allRunning,
        allFinished,
        explicit,
      ] = await Promise.all([
        list([], leftEnv),
        list(["--mine"], rightEnv),
        list(["--status", "running"], leftEnv),
        list(["--all", "--status", "running"]),
        list(["--all", "--status", "finished"]),
        list(["--dispatcher", rightDispatcher], leftEnv),
      ]);
      expect(leftSessions).toEqual([
        {
          callerTools: unavailableCallerTools("unsupported_transport"),
          dispatchDefaults: expect.any(Object),
          promptDelivered: true,
          interruptNote: true,
          sessionMode: { requested: null, applied: null },
          resultFile: null,
          resultFileSource: null,
          adapterProcess: { pid: expect.any(Number), pgid: expect.any(Number) },
          id: expect.any(String),
          acpSessionId: expect.any(String),
          permissionMode: "deny",
          allowances: [],
          lastActivityAt: expect.any(String),
          timing: {
            firstOutputAt: expect.any(String),
            permissionWaitMs: 0,
            queueWaitMs: 0,
            slotWaitMs: 0,
          },
          selection: {
            requested: { model: null, effort: null },
            confirmedAt: expect.any(String),
            confirmed: { model: "standard", effort: "low" },
          },
          selectionConfigIds: { model: "model", effort: "reasoning_effort" },
          target: "codex",
          targetId: "codex-acp",
          launcher: {
            source: "worktree-override",
            command: process.execPath,
            args: [peer, "codex"],
            version: null,
          },
          dispatcher: "left",
          caller: {
            host: "codex",
            conversationId: "unused",
            source: "detected",
          },
          status: "running",
          startedAt: expect.any(String),
          runStartedAt: expect.any(String),
          queuedAt: null,
          finishedAt: null,
          exitCode: null,
          cwd: workspace,
          dispatcherCwd: process.cwd(),
          dispatcherProject: expect.any(String),
        },
      ]);
      expect(rightSessions).toEqual([
        {
          ...leftSessions[0],
          adapterProcess: { pid: expect.any(Number), pgid: expect.any(Number) },
          selection: {
            ...leftSessions[0].selection,
            confirmedAt: expect.any(String),
          },
          lastActivityAt: expect.any(String),
          timing: {
            permissionWaitMs: 0,
            queueWaitMs: 0,
            slotWaitMs: 0,
            firstOutputAt: expect.any(String),
          },
          dispatcher: rightDispatcher,
          caller: {
            host: "codex",
            conversationId: "right",
            source: "detected",
          },
          id: expect.any(String),
          acpSessionId: expect.any(String),
          startedAt: expect.any(String),
          runStartedAt: expect.any(String),
          queuedAt: null,
        },
      ]);
      running = [...leftSessions, ...rightSessions];
      for (const { lastActivityAt, timing } of running) {
        expect(lastActivityAt).toBe(
          new Date(timing?.firstOutputAt ?? "").toISOString(),
        );
      }
      expect(new Set(running.map(({ id }) => id)).size).toBe(2);
      expect(
        new Set(running.map(({ acpSessionId }) => acpSessionId)).size,
      ).toBe(2);
      expect(allRunning).toHaveLength(2);
      expect(allRunning).toEqual(expect.arrayContaining(running));
      expect(allFinished).toEqual([]);
      expect(leftRunning).toEqual(leftSessions);
      expect(explicit).toEqual(rightSessions);

      const invalid = await Promise.all([
        runCli(["sessions"]),
        runCli(["sessions"], "", {
          CODEX_THREAD_ID: "left",
          CLAUDE_CODE_SESSION_ID: "right",
        }),
        runCli(["sessions", "--mine"]),
        runCli(["sessions", "--status", "running"]),
        runCli(["sessions", "--mine", "--all"], "", leftEnv),
        runCli(["sessions", "--mine", "--dispatcher", "left"], "", leftEnv),
        runCli(["sessions", "--all", "--dispatcher", "left"], "", leftEnv),
      ]);
      for (const { status, out, err } of invalid) {
        expect(status).not.toBe(0);
        expect(out).toBe("");
        expect(err).not.toBe("");
      }
    } finally {
      left.kill("SIGTERM");
      right.kill("SIGTERM");
      await Promise.all([left.exited, right.exited]);
    }
    expect(await Promise.all([left.exited, right.exited])).toEqual([143, 143]);
    expect(await list(["--all", "--status", "running"])).toEqual([]);
    const finished = await list(["--all", "--status", "finished"]);
    expect(finished).toHaveLength(2);
    expect(finished).toEqual(
      expect.arrayContaining(
        running.map((session) => ({
          ...session,
          reportedModelSource: "unavailable",
          status: "interrupted",
          finishedAt: expect.any(String),
          exitCode: 143,
          error: "interrupted (SIGTERM)",
        })),
      ),
    );
  },
  scaled(60_000),
);

test(
  "dispatches persist completion, failure and cancellation without prompt or output",
  async () => {
    const prompt = "private prompt 04d6";
    const output = "private output 1bf3";
    const [success, failure, cancellation] = await Promise.all([
      runCli([...dispatch(), "--dispatcher", "explicit"], prompt, {
        TAUBE_DISPATCHER: "unused",
        CODEX_THREAD_ID: "also-unused",
        CODEX_PATH: output,
      }),
      runCli(dispatch(), "exit before completion", {
        CLAUDE_CODE_SESSION_ID: "failed",
      }),
      runCli(dispatch(), "cancelled", {
        TAUBE_DISPATCHER: "cancelled",
        GROK_SESSION_ID: "caller",
      }),
    ]);
    expect([success.status, failure.status, cancellation.status]).toEqual([
      0, 1, 130,
    ]);
    expect(success.out).toContain(output);
    expect(cancellation.out).toBe("partial");

    const sessions = await list(["--all", "--status", "finished"]);
    expect(sessions).toHaveLength(3);
    const completed = sessions.find(
      ({ dispatcher }) => dispatcher === "explicit",
    );
    expect(
      sessions.find(({ dispatcher }) => dispatcher === "claude:failed"),
    ).toMatchObject({
      status: "failed",
      exitCode: 1,
    });
    expect(
      sessions.find(({ dispatcher }) => dispatcher === "cancelled"),
    ).toMatchObject({
      status: "interrupted",
      exitCode: 130,
    });
    expect(completed).toMatchObject({ status: "completed", exitCode: 0 });
    const reply = JSON.parse(success.out);
    expect(reply.sessionId).toBe(completed?.acpSessionId);
    expect(reply.dispatcher).toBe(completed?.id);

    const nested = await runCli(dispatch(), "nested prompt", {
      TAUBE_DISPATCHER: reply.dispatcher,
      CODEX_THREAD_ID: "also-unused",
    });
    expect(nested.status).toBe(0);
    expect(
      await list(["--mine"], { TAUBE_DISPATCHER: reply.dispatcher }),
    ).toEqual([
      expect.objectContaining({
        acpSessionId: JSON.parse(nested.out).sessionId,
      }),
    ]);
    const state = await readState(stateHome);
    expect(state).toContain(reply.sessionId);
    expect(state).not.toContain(prompt);
    expect(state).not.toContain(output);
    expect(state).not.toContain("partial");
  },
  scaled(25_000),
);

test(
  "a dispatch whose owner is killed no longer appears as running",
  async () => {
    const env = { TAUBE_DISPATCHER: "abrupt-exit", GROK_SESSION_ID: "caller" };
    const child = startCli(dispatch(), "wait", env);
    let running: Session[] = [];
    try {
      await awaitPrompt(child);
      running = await list(["--mine", "--status", "running"], env);
      expect(running).toHaveLength(1);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect(await list(["--mine", "--status", "running"], env)).toEqual([]);
    expect(await list(["--mine", "--status", "finished"], env)).toEqual([
      expect.objectContaining({
        id: running[0]?.id,
        acpSessionId: running[0]?.acpSessionId,
        status: "interrupted",
      }),
    ]);
  },
  scaled(25_000),
);

test(
  "caller discovery reads only the launcher environment and rejects model probes",
  async () => {
    const args = ["surfaces", "--caller"];
    const env = {
      TAUBE_DISPATCHER: "grok:group",
      CODEX_THREAD_ID: "actual-thread",
    };
    const known = await runCli(args, "", env);
    expect(known.status, known.err).toBe(0);
    expect(JSON.parse(known.out)).toEqual({
      caller: {
        host: "codex",
        conversationId: "actual-thread",
        source: "detected",
      },
    });
    for (const vars of [{}, { ...env, CLAUDE_CODE_SESSION_ID: "ambiguous" }]) {
      const probe = await runCli(args, "", vars);
      expect(probe.status, probe.err).toBe(0);
      expect(JSON.parse(probe.out)).toEqual({
        caller: { source: "unknown", host: null, conversationId: null },
      });
    }
    for (const extra of [
      ["--models"],
      ["--cwd", workspace],
      ["codex"],
      ["--caller-harness", "claude"],
    ]) {
      expect((await runCli([...args, ...extra])).status).toBe(1);
    }
    await expect(readdir(stateHome)).rejects.toMatchObject({ code: "ENOENT" });
  },
  scaled(60_000),
);

test.each(["foreground", "detached"])(
  "%s dispatch validates the fallback before registration and persists its source",
  async (mode) => {
    const flags = [
      "--caller-harness",
      "github-actions",
      "--caller-session-id",
      "actual",
    ];
    const args = [
      ...dispatch(),
      "--request-id",
      "job",
      "--output",
      "json",
      ...(mode === "detached" ? ["--detach"] : []),
    ];
    const group = { TAUBE_DISPATCHER: "shared" };
    const known = { ...group, CODEX_THREAD_ID: "different" };
    const ambiguous = { ...known, CLAUDE_CODE_SESSION_ID: "another" };
    for (const [invalid, env, code] of [
      [[], group, "caller_required"],
      [[], ambiguous, "caller_ambiguous"],
      [flags, known, "caller_conflict"],
      [flags.slice(0, 2), known, "caller_invalid"],
      [[...flags.slice(0, 3), " "], known, "caller_invalid"],
    ] as const) {
      const failed = await runCli([...args, ...invalid], "hello", env);
      expect(failed.status).toBe(1);
      expect(failed.err).toContain(`taube: ${code}:`);
      expect(JSON.parse(failed.out)).toMatchObject({
        sessionId: null,
        reportedModelSource: "unavailable",
        status: "failed",
        exitCode: 1,
        errorCode: code,
        error: expect.stringContaining("--caller-harness"),
      });
      if (code !== "caller_conflict")
        expect(failed.err).toContain("--caller-session-id");
    }
    await expect(readdir(stateHome)).rejects.toMatchObject({ code: "ENOENT" });
    const launcher = mode === "detached" ? ambiguous : group;
    const result = await runCli([...args, ...flags], "hello", launcher);
    expect(result.status, result.err).toBe(0);
    const duplicate = await runCli([...args, ...flags], "again", launcher);
    expect(duplicate.status).toBe(1);
    expect(duplicate.err).toContain("already exists for this dispatcher");
    const waited = await runCli(
      ["sessions", "wait", "--request-id", "job", "--timeout-ms", "5000"],
      "",
      known,
    );
    expect(waited.status, waited.err).toBe(0);
    const [record] = await list([], known);
    expect(record).toMatchObject({
      status: "completed",
      dispatcher: "shared",
      target: "codex",
      caller: {
        host: "github-actions",
        conversationId: "actual",
        source: "provided",
      },
    });
    expect(JSON.parse(waited.out).sessions).toEqual([
      { ...record, turnNumber: 1 },
    ]);
    const saved = await readdir(join(stateHome, "sessions"));
    expect(saved).toHaveLength(1);
    expect(
      JSON.parse(await readFile(join(stateHome, "sessions", saved[0]), "utf8"))
        .session,
    ).toEqual(record);
  },
  scaled(60_000),
);

test(
  "two conversations share a dispatcher and its request namespace",
  async () => {
    const group = " codex:operator-chosen ";
    const alpha = { TAUBE_DISPATCHER: group, CLAUDE_CODE_SESSION_ID: "alpha" };
    const beta = { TAUBE_DISPATCHER: "other", CLAUDE_CODE_SESSION_ID: "beta" };
    const named = (name: string) => [...dispatch(), "--request-id", name];
    const [first, second] = await Promise.all([
      runCli(
        [
          ...named("a"),
          "--caller-harness",
          "claude",
          "--caller-session-id",
          "alpha",
        ],
        "hello",
        alpha,
      ),
      runCli([...named("b"), "--dispatcher", group, "--detach"], "world", beta),
    ]);
    expect([first.status, second.status]).toEqual([0, 0]);
    const reader = { TAUBE_DISPATCHER: group, CODEX_THREAD_ID: "observer" };
    const waited = await runCli(
      ["sessions", "wait", "--request-id", "b", "--timeout-ms", "5000"],
      "",
      reader,
    );
    expect(waited.status, waited.err).toBe(0);
    const sessions = await list(["--mine"], reader);
    expect(sessions).toHaveLength(2);
    for (const [requestId, conversationId] of [
      ["a", "alpha"],
      ["b", "beta"],
    ]) {
      expect(sessions.find((s) => s.requestId === requestId)).toMatchObject({
        target: "codex",
        dispatcher: group,
        status: "completed",
        caller: { host: "claude", conversationId, source: "detected" },
      });
    }
    for (const conversationId of ["alpha", "beta"]) {
      const flags = [
        "--caller-harness",
        "claude",
        "--caller-session-id",
        conversationId,
      ];
      expect(
        await list(["list", ...flags, "--status", "completed"], reader),
      ).toEqual(
        sessions.filter(
          (session) => session.caller?.conversationId === conversationId,
        ),
      );
      expect(
        await list(flags, {
          ...reader,
          LOSOFT_TAUBE_HOME: join(home, "empty"),
        }),
      ).toEqual([]);
    }
    const duplicate = await runCli(
      [...named("a"), "--dispatcher", group],
      "again",
      beta,
    );
    expect(duplicate.status).toBe(1);
    expect(duplicate.err).toContain("already exists for this dispatcher");
  },
  scaled(60_000),
);

test(
  "caller filter flags are paired and exclusive on list, turns and wait",
  async () => {
    const pair = ["--caller-harness", "claude", "--caller-session-id", "alpha"];
    for (const command of [
      ["list"],
      ["turns", "session"],
      ["wait", "session"],
    ]) {
      for (const [flags, error] of [
        [["--caller-harness", "claude"], "together"],
        [["--caller-session-id", "alpha"], "together"],
        [[...pair, "--caller-session-id", "alpha"], "exactly once"],
        [[...pair.slice(0, -1), " "], "nonblank"],
        [[...pair, "--mine"], "Choose one scope"],
        [[...pair, "--all"], "Choose one scope"],
        [[...pair, "--dispatcher", "claude:alpha"], "Choose one scope"],
      ] as const) {
        const { status, out, err } = await runCli([
          "sessions",
          ...command,
          ...flags,
        ]);
        expect(status).toBe(1);
        expect(out).toBe("");
        expect(err).toContain(error);
      }
    }
    for (const command of [
      ["watch", "--once"],
      ["send", "session", "--prompt", "text"],
      ["prune", "--older-than", "30d"],
    ]) {
      const { status, err } = await runCli(["sessions", ...command, ...pair]);
      expect(status).toBe(1);
      expect(err).toContain("Unknown option '--caller-harness'");
    }
  },
  scaled(60_000),
);

test(
  "a nested dispatch ignores the outer host signals and keeps the parent scope",
  async () => {
    const wrapper = join(import.meta.dir, "fixtures/nested-caller.ts");
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: {
          codex: { argv: [process.execPath, wrapper, "codex"] },
          "grok-build": { argv: [process.execPath, peer, "grok"] },
        },
      }),
    );
    const outer = await runCli(dispatch(), "hello", {
      CODEX_THREAD_ID: "outer",
      CODEX_TOOL_CALL_ID: "outer-call",
    });
    expect(outer.status, outer.err).toBe(0);
    const parentId = JSON.parse(outer.out).dispatcher;
    const children = await list(["--dispatcher", parentId]);
    expect(children).toHaveLength(1);
    expect(children.find((s) => s.requestId === "inner")?.caller).toEqual({
      host: "claude",
      conversationId: "inner-conversation",
      source: "detected",
    });
  },
  scaled(60_000),
);

test.each([
  {},
  { caller: null },
  { caller: { host: "claude", conversationId: "previous" } },
])("historic reads preserve the saved caller fields %j", async (saved) => {
  const group = "claude:looks-like-a-conversation";
  const env = { TAUBE_DISPATCHER: group };
  const directory = join(stateHome, "sessions");
  const path = join(directory, "old.json");
  await mkdir(directory, { recursive: true });
  const legacy = {
    ...saved,
    id: "old",
    target: "codex",
    cwd: workspace,
    dispatcher: group,
    acpSessionId: "target-session",
    status: "completed",
    exitCode: 0,
  };
  const bytes = JSON.stringify({ session: legacy });
  await writeFile(path, bytes);
  const [record] = await list([], env);
  expect(record).toMatchObject(legacy);
  if ("caller" in saved) expect(record.caller).toEqual(saved.caller);
  else expect(record).not.toHaveProperty("caller");
  expect(await readFile(path, "utf8")).toBe(bytes);
});

test("a launcher failure before ACP startup remains visible to --all", async () => {
  const adapter = join(stateHome, "adapters", "codex-acp");
  await mkdir(adapter, { recursive: true });
  await writeFile(
    join(adapter, "active.json"),
    JSON.stringify({
      command: process.execPath,
      args: [peer, "codex"],
      env: {},
      version: "2.13.0",
    }),
  );
  const result = await runCli(
    ["dispatch", "codex", "--cwd", join(workspace, "missing")],
    "brief",
    { GROK_SESSION_ID: "fixture" },
  );
  expect(result.status).toBe(1);
  const records = await list(["--all", "--status", "failed"]);
  expect(records).toEqual([
    expect.objectContaining({
      dispatcher: null,
      caller: { host: "grok", conversationId: "fixture", source: "detected" },
      acpSessionId: null,
      status: "failed",
      exitCode: 1,
    }),
  ]);
});

test(
  "watch selects an alias and rejects competing selectors",
  async () => {
    const env = {
      GROK_SESSION_ID: detectedCallerEnv.GROK_SESSION_ID,
      TAUBE_DISPATCHER: "owner",
    };
    const dispatched = await runCli(
      [
        ...dispatch(),
        "--alias",
        "review",
        "--prompt",
        "review",
        "--output",
        "json",
      ],
      "",
      env,
    );
    expect(dispatched).toMatchObject({ status: 0, err: "" });
    const id = JSON.parse(dispatched.out).sessionId;

    const args = ["sessions", "watch", "--alias", "review", "--once"];
    const watched = await runCli(args, "", env);
    expect(watched).toMatchObject({ status: 0, err: "" });
    expect(JSON.parse(watched.out.trim().split("\n")[0])).toMatchObject({
      type: "status",
      session: { id },
    });
    const conflict = await runCli([...args, "--id", id], "", env);
    expect(conflict.status).toBe(1);
    expect(conflict.err).toContain("Choose one of");
  },
  scaled(60_000),
);

test("restricted empty lists report only status-filtered aggregates", async () => {
  const args = ["sessions", "list", "--dispatcher", "absent"];
  const empty = await runCli(args);
  expect(empty).toMatchObject({ status: 0, err: "" });
  const zero = { sessions: [], outOfScope: { sessions: 0, remote: 0 } };
  expect(JSON.parse(empty.out)).toEqual(zero);
  const caller = await runCli([
    "sessions",
    "list",
    "--caller-harness",
    "claude",
    "--caller-session-id",
    "empty",
  ]);
  expect(caller).toMatchObject({ status: 0, err: "" });
  expect(JSON.parse(caller.out)).toEqual(zero);
  const unrestricted = await runCli(["sessions", "list", "--all"]);
  expect(unrestricted).toMatchObject({ status: 0, err: "" });
  expect(JSON.parse(unrestricted.out)).toEqual({ sessions: [] });

  const records = [
    {
      id: "private-one",
      dispatcher: "one",
      status: "completed",
      origin: { hostname: "machine-a" },
    },
    {
      id: "private-two",
      dispatcher: "two",
      status: "failed",
      origin: { hostname: "machine-a" },
    },
    {
      id: "private-three",
      dispatcher: "two",
      status: "failed",
      origin: { hostname: "machine-b" },
    },
    { id: "private-legacy", dispatcher: "three", status: "completed" },
    {
      id: "private-empty-origin",
      dispatcher: "three",
      status: "completed",
      origin: {},
    },
    {
      id: "private-invalid-origin",
      dispatcher: "three",
      status: "completed",
      origin: { hostname: "user@machine" },
    },
  ];
  const directory = join(stateHome, "sessions");
  await mkdir(directory, { recursive: true });
  for (const record of records)
    await writeFile(
      join(directory, `${record.id}.json`),
      JSON.stringify({
        session: {
          startedAt: "2026-01-01T00:00:00Z",
          finishedAt: "2026-01-01T00:00:01Z",
          target: "fixture",
          cwd: workspace,
          ...record,
        },
      }),
    );

  for (const [status, sessions, remote] of [
    ["finished", 6, 3],
    ["completed", 4, 1],
    ["failed", 2, 2],
    ["running", 0, 0],
  ] as const) {
    const result = await runCli([...args, "--status", status]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      sessions: [],
      outOfScope: { sessions, remote },
    });
    expect(result.err.trim()).toBe(
      sessions
        ? `${sessions} sessions of other callers; taube sessions list --all shows them.`
        : "",
    );
  }
  const all = await runCli(["sessions", "list", "--all"]);
  expect(all).toMatchObject({ status: 0, err: "" });
  expect(JSON.parse(all.out)).toEqual({
    sessions: expect.arrayContaining(
      records.map((record) => expect.objectContaining(record)),
    ),
  });
  const missing = await runCli(["sessions", "list"]);
  expect(missing).toMatchObject({ status: 1, out: "" });
  expect(missing.err).toBe(
    "taube: Could not identify the current dispatcher. Use --dispatcher ID to select a dispatcher or --all to include every dispatcher.\n",
  );
});
