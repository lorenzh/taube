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
import type { SessionRecord as Session } from "../src/sessions.ts";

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
        CODEX_THREAD_ID: undefined,
        CLAUDE_CODE_SESSION_ID: undefined,
        ...env,
      },
      timeout: 15_000,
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

test("concurrent dispatchers see their own running sessions by default", async () => {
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
        id: expect.any(String),
        acpSessionId: expect.any(String),
        selection: {
          requested: { model: null, effort: null },
          confirmed: { model: "standard", effort: "low" },
        },
        target: "codex",
        dispatcher: "left",
        status: "running",
        startedAt: expect.any(String),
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
        dispatcher: rightDispatcher,
        id: expect.any(String),
        acpSessionId: expect.any(String),
        startedAt: expect.any(String),
      },
    ]);
    running = [...leftSessions, ...rightSessions];
    expect(new Set(running.map(({ id }) => id)).size).toBe(2);
    expect(new Set(running.map(({ acpSessionId }) => acpSessionId)).size).toBe(
      2,
    );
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
        status: "interrupted",
        finishedAt: expect.any(String),
        exitCode: 143,
      })),
    ),
  );
}, 25_000);

test("dispatches persist completion, failure and cancellation without prompt or output", async () => {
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
    runCli(dispatch(), "cancelled", { TAUBE_DISPATCHER: "cancelled" }),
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
    expect.objectContaining({ acpSessionId: JSON.parse(nested.out).sessionId }),
  ]);
  const state = await readState(stateHome);
  expect(state).toContain(reply.sessionId);
  expect(state).not.toContain(prompt);
  expect(state).not.toContain(output);
  expect(state).not.toContain("partial");
}, 25_000);

test("a dispatch whose owner is killed no longer appears as running", async () => {
  const env = { TAUBE_DISPATCHER: "abrupt-exit" };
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
}, 25_000);

test("a launcher failure before ACP startup remains visible to --all", async () => {
  const result = await runCli(
    ["dispatch", "codex", "--cwd", join(workspace, "missing")],
    "brief",
  );
  expect(result.status).toBe(1);
  const records = await list(["--all", "--status", "failed"]);
  expect(records).toEqual([
    expect.objectContaining({
      dispatcher: null,
      acpSessionId: null,
      status: "failed",
      exitCode: 1,
    }),
  ]);
});
