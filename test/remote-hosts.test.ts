import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
const root = resolve(import.meta.dir, "..");
const command = ["node", join(root, "dist/cli.js")];
const adapter = ["node", join(root, "dist/taube-test-acp.js")];
let dir: string, home: string;
const json = (path: string, data: unknown) =>
  writeFile(path, JSON.stringify(data));
async function run(args: string[], ok = true, callerTools = false) {
  const p = Bun.spawn([...command, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      ...detectedCallerEnv,
      TAUBE_DISPATCHER: "fixture",
      TAUBE_TEST_CALLER_TOOLS: callerTools ? "1" : undefined,
      LOSOFT_TAUBE_HOME: home,
      FAKE_ROOT: dir,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: dir,
      PATH: `${dir}:${process.env.PATH}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  expect(code, err + out).toBe(ok ? 0 : 1);
  return ok ? out : err + out;
}
const call = async (...args: string[]) => JSON.parse(await run(args));
const host = (ssh: string) => ({
  ssh,
  command,
  description: "Build",
  labels: ["build", "unix"],
});
async function localConfig(hosts: object, extra: object = {}) {
  await json(join(home, "config.json"), { hosts, ...extra });
}
async function receiver(ssh: string, extra: object = {}) {
  const path = join(dir, ssh);
  await mkdir(join(path, "auth"), { recursive: true });
  await json(join(path, "config.json"), {
    agents: { fixture: { argv: adapter } },
    ...extra,
  });
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tb-"));
  home = join(dir, "local");
  await mkdir(home);
  await symlink(join(root, "test/fixtures/fake-ssh.cjs"), join(dir, "ssh"));
  await receiver("pi5");
  await localConfig({ a: host("pi5") });
});
afterEach(() => rm(dir, { recursive: true, force: true }));
test("host config validates atomic edits and labels", async () => {
  const cfg = (...a: string[]) => call("config", ...a, "--output", "json");
  await cfg("add", "hosts.a.labels", "large");
  expect((await cfg("get", "hosts.a.labels")).value).toContain("large");
  await cfg("remove", "hosts.a.labels", "large");
  for (const [key, value] of [
    ["hosts.auto", '{"ssh":"x"}'],
    ["hosts.local", '{"ssh":"x"}'],
    ["hosts.-a", '{"ssh":"x"}'],
    ["hosts.empty", "{}"],
    ["hosts.a.command", "[]"],
    ["hosts.a.bad", "0"],
  ]) {
    const e = JSON.parse(
      await run(["config", "set", key, value, "--output", "json"], false),
    );
    expect(e.error.code).toBe("invalid_config");
    expect(e.error.path).toStartWith(key);
  }
});
test("hosts connect opens, reuses and closes an interactive master connection", async () => {
  const log = async () =>
    (await readFile(join(dir, "calls"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
  const master = () => readFile(join(dir, "master-pi5"), "utf8");
  expect(await call("hosts", "connect", "a", "--json")).toEqual({
    host: "a",
    status: "connected",
    persist: "8h",
  });
  const open = (await log()).at(-1) ?? [];
  expect(open).not.toContain("BatchMode=yes");
  for (const option of [
    "BatchMode=no",
    "ControlMaster=yes",
    "ControlPersist=8h",
    "ServerAliveInterval=30",
    "ServerAliveCountMax=3",
  ])
    expect(open).toContain(option);
  expect(open.find((o) => o.startsWith("ControlPath="))).toBe(
    (await log())[0]?.find((o) => o.startsWith("ControlPath=")),
  );
  expect((await call("hosts", "connect", "a", "--json")).status).toBe(
    "already_connected",
  );
  expect((await call("hosts", "disconnect", "a", "--json")).status).toBe(
    "disconnected",
  );
  expect((await log()).at(-1)).toContain("stop");
  expect((await call("hosts", "disconnect", "a", "--json")).status).toBe(
    "not_connected",
  );
  expect(await run(["hosts", "connect", "a", "--persist", "30m"])).toContain(
    "idle for 30m",
  );
  expect(await master()).toContain("ControlPersist=30m");
  expect(
    (await call("hosts", "disconnect", "a", "--force", "--json")).status,
  ).toBe("disconnected");
  expect((await log()).at(-1)).toContain("exit");
  expect(
    await run(["hosts", "connect", "a", "--persist", "forever"]),
  ).toContain("until it closes");
  expect(await master()).toContain("ControlPersist=yes");
  await call("hosts", "disconnect", "a", "--json");
  // A master that a batch probe left behind is replaced, not reused.
  await writeFile(join(dir, "master-pi5"), "ControlPersist=60");
  expect((await call("hosts", "connect", "a", "--json")).status).toBe(
    "connected",
  );
  expect((await log()).at(-2)).toContain("stop");
  expect(await master()).toContain("ControlPersist=8h");
  for (const bad of ["soon", "0", "0s"])
    expect(
      await run(["hosts", "connect", "a", "--persist", bad], false),
    ).toContain("--persist");
  expect(await run(["hosts", "connect", "nope"], false)).toContain(
    "Unknown host nope",
  );
});
test("parallel probes, protocol, authentication, cache, deadlines and private control sockets", async () => {
  await localConfig(
    Object.fromEntries(
      ["pi5", "denied", "down", "old", "slow"].map((n) => [n, host(n)]),
    ),
  );
  const { hosts } = await call("hosts", "--json");
  expect(hosts[0].name).toBe("local");
  expect(hosts[1].status.adapters).toContainEqual({
    id: "fixture",
    available: true,
    authenticated: null,
  });
  expect(hosts[1].status.slots).toEqual({ limit: null, free: null, used: 0 });
  expect(hosts[2]).toMatchObject({
    reachable: false,
    error: "auth_required",
    status: null,
  });
  expect(hosts[3].error).toContain("connection refused");
  expect(hosts[4].compatible).toBe(false);
  expect(hosts[5].error).toContain("timeout");
  expect(await run(["hosts"])).toContain("run: taube hosts connect denied");
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[]);
  expect(calls).toHaveLength(5);
  expect(calls[0]).toContain("BatchMode=yes");
  expect(calls[0]).toContain("ConnectTimeout=3");
  expect(calls[0]).toContain("ControlMaster=auto");
  expect(
    new Set(calls.map((c) => c.find((o) => o.startsWith("ControlPath=")))).size,
  ).toBe(5);
  expect((await stat(join(home, "ssh"))).mode & 0o777).toBe(0o700);
  expect(
    await run(
      ["dispatch", "fixture", "--host", "denied", "--prompt", "x"],
      false,
    ),
  ).toContain("auth_required");
  const failure = await run(
    [
      "dispatch",
      "fixture",
      "--host",
      "denied",
      "--output",
      "json",
      "--prompt",
      "x",
    ],
    false,
  );
  expect(failure).toContain('"errorCode":"auth_required"');
  expect(failure).not.toContain('"failure":');
  home = join(dir, "x".repeat(110));
  await mkdir(home);
  await localConfig({ a: host("pi5") });
  expect(
    (await call("surfaces", "--host", "a")).targets.some(
      (t: { id: string }) => t.id === "fixture",
    ),
  ).toBe(true);
  expect(await readFile(join(dir, "calls"), "utf8")).toContain(
    "ControlMaster=no",
  );
});
const dispatch = (...args: string[]) =>
  call(
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt",
    "a '$HOME'\nb",
    "--output",
    "json",
    ...args,
  );
test("SSH relays answers, authoritative sessions, turn events and invoking defaults", async () => {
  await receiver("pi5", {
    defaults: { permissionMode: "caller" },
    maxSessions: 2,
  });
  await localConfig({ a: host("pi5") }, { defaults: { interruptNote: false } });
  const result = await dispatch();
  expect(result).toMatchObject({
    host: "a",
    text: "test-acp: a '$HOME'\nb",
    dispatchDefaults: {
      values: { interruptNote: false, permissionMode: "deny" },
    },
  });
  const id = result.sessionId;
  const sessions = (...a: string[]) =>
    call("sessions", ...a, "--host", "a", "--all");
  expect((await sessions("list")).sessions[0]).toMatchObject({ id, host: "a" });
  expect((await sessions("wait", id)).sessions[0].host).toBe("a");
  expect((await sessions("watch", "--id", id, "--once")).session.host).toBe(
    "a",
  );
  const lines = await run([
    "sessions",
    "turns",
    id,
    "--host",
    "a",
    "--all",
    "--watch",
    "--deltas",
  ]);
  for (const line of lines.trim().split("\n"))
    expect(JSON.parse(line).host).toBe("a");
  await cp(join(dir, "pi5"), join(dir, "copy"), { recursive: true });
  await localConfig({ a: host("pi5"), b: host("copy") });
  expect(
    (await call("sessions", "list", "--host", "b", "--all")).sessions[0],
  ).toMatchObject({ id, host: "b" });
  await localConfig({ a: { ...host("pi5"), maxSessions: 1 } });
  expect(await run(["dispatch", "fixture", "--host", "a"], false)).toContain(
    "maxSessions mismatch",
  );
  await localConfig(
    { a: host("pi5") },
    { defaults: { permissionMode: "caller" } },
  );
  expect(await run(["dispatch", "fixture", "--host", "a"], false)).toContain(
    "requires --permission-mode deny",
  );
});
async function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  return p.stdout.toString().trim();
}
test("repository runs fetch into one bare repo, push fresh branches and report rejection", async () => {
  await git(dir, "init", "-b", "main", "source");
  const src = join(dir, "source");
  await git(
    src,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  await git(dir, "clone", "--bare", "source", "origin.git");
  const repo = join(dir, "origin.git");
  const a = await dispatch("--repo", repo, "--ref", "main");
  const b = await dispatch("--repo", repo, "--ref", a.worktree.base);
  expect(a.worktree.path).not.toBe(b.worktree.path);
  expect(await readdir(join(dir, "pi5/repositories"))).toHaveLength(1);
  expect(await git(repo, "rev-parse", b.worktree.branch)).toBe(a.worktree.base);
  await writeFile(join(repo, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", {
    mode: 0o755,
  });
  expect(
    await run(
      [
        "dispatch",
        "fixture",
        "--host",
        "a",
        "--repo",
        repo,
        "--ref",
        "main",
        "--prompt",
        "x",
        "--output",
        "json",
      ],
      false,
    ),
  ).toContain("rejected");
});
test(
  "ten concurrent admissions share two labelled receivers within their target limits",
  async () => {
    for (const dest of ["pi5", "vm"]) {
      await receiver(dest, {
        maxSessions: 8,
        maxSessionsPerTarget: { fixture: 5 },
        agents: {
          fixture: { argv: [...adapter, "--scenario", join(dir, "slow.json")] },
        },
      });
      await json(join(dir, dest, "auth/fixture.json"), {
        authenticated: true,
        checkedAt: new Date().toISOString(),
      });
    }
    await json(join(dir, "slow.json"), {
      steps: [{ prompt: "x", text: "ok", delayMs: 10000 }],
    });
    await localConfig({
      a: host("pi5"),
      b: host("vm"),
      ignored: { ...host("down"), labels: ["build"] },
    });
    const args = [
      "dispatch",
      "fixture",
      "--host",
      "auto",
      "--host-label",
      "unix",
      "--host-label",
      "build",
      "--detach",
      "--prompt",
      "x",
    ];
    const receipts = await Promise.all(
      Array.from({ length: 10 }, () => call(...args)),
    );
    expect(receipts.filter((r) => r.host === "a")).toHaveLength(5);
    expect(receipts.filter((r) => r.host === "b")).toHaveLength(5);
    expect(receipts.every((r) => r.queue?.pool === r.host)).toBe(true);
    expect(await run(args, false)).toContain("No eligible host");
    const waited = await call(
      ...args.filter((a) => a !== "--detach"),
      "--host-wait-ms",
      "20000",
      "--output",
      "json",
    );
    expect(waited.status).toBe("completed");
    for (const name of ["a", "b"]) {
      const ids = receipts
        .filter((r) => r.host === name)
        .map((r) => r.sessionId);
      const result = await call(
        "sessions",
        "wait",
        ...ids,
        "--all",
        "--host",
        name,
      );
      expect(
        result.sessions.every(
          (s: { status: string }) => s.status === "completed",
        ),
      ).toBe(true);
    }
  },
  scaled(60000),
);

test("receiver selects latest and the advertised mode in its worktree", async () => {
  await git(dir, "init", "-b", "main", "project");
  const project = join(dir, "project");
  await json(join(project, ".acpxrc.json"), {
    agents: {
      claude: {
        argv: [
          "node",
          join(root, "fixtures/resume-agent.ts"),
          "mode-from-file",
        ],
      },
    },
  });
  await writeFile(join(project, ".fixture-mode"), "selection-modes");
  await git(project, "add", ".");
  await git(
    project,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "adapter",
  );
  await git(dir, "clone", "--bare", "project", "fixture.git");
  await localConfig(
    { a: host("pi5") },
    {
      defaults: {
        targets: { claude: { model: "latest", mode: "act", output: "json" } },
      },
    },
  );
  const result = await call(
    "dispatch",
    "claude",
    "--host",
    "a",
    "--prompt",
    "first",
    "--repo",
    join(dir, "fixture.git"),
    "--ref",
    "main",
  );
  expect(result.selection.requested.model).toBe("fixture/default");
  expect(result.sessionMode).toEqual({ requested: "act", applied: "act" });
  expect(result.dispatchDefaults.sources.model).toBe("target");
});
test("typed pool keys, eligibility and unlimited capacity ordering", async () => {
  await receiver("pi5", {
    maxSessions: 20,
    maxSessionsPerTarget: { claude: 4, "claude-acp": 2 },
  });
  await receiver("vm");
  for (const n of ["pi5", "vm"])
    await json(join(dir, n, "auth/fixture.json"), {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    });
  await receiver("unsigned");
  await localConfig({
    finite: host("pi5"),
    unlimited: { ...host("vm"), maxSessions: null },
    unsigned: host("unsigned"),
    old: host("old"),
    down: host("down"),
  });
  const info = await call("hosts", "--json");
  expect(info.hosts[1].status.targetPools).toMatchObject({
    claude: "claude",
    "claude-acp": "claude-acp",
  });
  expect(info.hosts[1].status.targetSlots["claude-acp"]).toEqual({
    limit: 2,
    used: 0,
    free: 2,
  });
  const result = await call(
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "unix",
    "--prompt",
    "x",
    "--output",
    "json",
  );
  expect(result.host).toBe("unlimited");
});

test("prompt-file is read by the invoker and SSH relays its exact text", async () => {
  const prompt = "x".repeat(160000);
  await writeFile(join(dir, "brief.txt"), prompt);
  const result = await run([
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt-file",
    "brief.txt",
  ]);
  expect(result).toBe(`test-acp: ${prompt}`);
});

test("remote dispatch and wait write result files in the caller directory", async () => {
  const result = await dispatch(
    "--result-file=answer.md",
    "--request-id",
    "first",
  );
  expect(await readFile(join(dir, "answer.md"), "utf8")).toBe(result.text);
  expect(result.resultFile).toBe(join(dir, "answer.md"));
  const wait = ["sessions", "wait", result.sessionId, "--host", "a", "--all"];
  const answer = (await call(...wait, "--result-file", "wait.md")).sessions[0];
  expect(await readFile(join(dir, "wait.md"), "utf8")).toBe(result.text);
  expect(answer).toMatchObject({
    resultFile: join(dir, "wait.md"),
    resultFileSource: result.resultFileSource,
  });
  expect(answer).not.toHaveProperty("response");
  expect(answer).not.toHaveProperty("finalResponse");
  const many = await call(
    ...wait,
    "--result-dir",
    "answers",
    "--include-response",
  );
  expect(many.sessions[0].response).toBe(result.text);
  expect(await readFile(join(dir, "answers/first.md"), "utf8")).toBe(
    result.text,
  );
  const second = await dispatch("--request-id", "second");
  expect(
    await run(
      [...wait, second.sessionId, "--any", "--result-file", "one.md"],
      false,
    ),
  ).toContain("Use --result-dir with several sessions");
  const both = await call(...wait, second.sessionId, "--result-dir=answers");
  expect(
    both.sessions
      .map((session: { resultFile: string }) => session.resultFile)
      .sort(),
  ).toEqual([join(dir, "answers/first.md"), join(dir, "answers/second.md")]);
  const files = await readdir(join(dir, "pi5"));
  for (const name of ["answer.md", "wait.md", "answers"])
    expect(files).not.toContain(name);
});

test("remote text dispatch streams the answer and reports local write failures", async () => {
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt",
    "line 1\nline 2",
  ];
  const path = join(dir, "text.md");
  await writeFile(path, "replace me");
  const output = await run([...args, "--result-file", path]);
  expect(output).toBe("test-acp: line 1\nline 2");
  expect(await readFile(path, "utf8")).toBe(output);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const failure = await run(
    [...args, "--result-file", "absent/answer", "--output", "json"],
    false,
  );
  expect(failure).toContain('"resultFile":null');
  expect(failure).toContain('"resultFileError":');
  expect(failure).toContain('"exitCode":1');
  expect(
    await run([...args, "--detach", "--result-file", "later"], false),
  ).toContain("Use sessions wait --host");
  expect(
    await run([...args, "--detach", "--result-dir", "later"], false),
  ).toContain("Use sessions wait --host");
  const log = await readFile(join(dir, "calls"), "utf8");
  expect(log).not.toContain("--result-file");
  expect(log).not.toContain("--result-dir");
});

test("automatic placement skips a receiver holding its only slot for a caller question", async () => {
  const ask = join(dir, "ask.json");
  const other = join(dir, "other.json");
  await json(ask, {
    steps: [
      {
        prompt: "ask",
        text: "waiting",
        toolCalls: [
          {
            name: "ask_caller",
            contains: "pending",
            arguments: {
              context: "Checking placement",
              finding: "The receiver has one slot",
              question: "Proceed?",
              kind: "text",
              recommendation: { text: "yes", why: "Continue the fixture" },
            },
          },
        ],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "answer accepted",
      },
    ],
  });
  await json(other, {
    steps: [{ prompt: "ordinary", text: "other receiver" }],
  });
  for (const [ssh, scenario] of [
    ["pi5", ask],
    ["vm", other],
  ]) {
    await receiver(ssh, {
      maxSessions: 1,
      maxSessionsPerTarget: { fixture: 1 },
      agents: { fixture: { argv: [...adapter, "--scenario", scenario] } },
    });
    await json(join(dir, ssh, "auth", "fixture.json"), {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    });
  }
  await localConfig({ a: host("pi5"), b: host("vm") });
  const held = JSON.parse(
    await run(
      [
        "dispatch",
        "fixture",
        "--host",
        "a",
        "--detach",
        "--prompt",
        "ask",
        "--require-tool",
        "ask_caller",
      ],
      true,
      true,
    ),
  );
  const pending = await call(
    "sessions",
    "wait",
    held.sessionId,
    "--host",
    "a",
    "--until-question",
    "--timeout-ms",
    "5000",
  );
  expect(pending.sessions[0].questionPending).toBe(true);
  const placed = await call(
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "build",
    "--prompt",
    "ordinary",
    "--output",
    "json",
  );
  expect(placed.host).toBe("b");
  await call(
    "sessions",
    "answer",
    held.sessionId,
    "--host",
    "a",
    "--question-id",
    pending.sessions[0].questionId,
    "--text",
    "yes",
  );
  const settled = await call(
    "sessions",
    "wait",
    held.sessionId,
    "--host",
    "a",
    "--include-final-response",
  );
  expect(settled.sessions[0].finalResponse).toBe("answer accepted");
});

test("remote wait rejects question and result-file flags before SSH or destination writes", async () => {
  const dst = join(dir, "results");
  const output = await run(
    [
      "sessions",
      "wait",
      "3aaad00d-0000-4000-8000-000000000000",
      "--until-question",
      "--include-attachments",
      "--result-dir",
      dst,
      "--host",
      "a",
    ],
    false,
  );
  expect(output).toContain("--until-question cannot be combined");
  expect(await Bun.file(join(dir, "calls")).exists()).toBe(false);
  await expect(stat(dst)).rejects.toMatchObject({ code: "ENOENT" });
});

test("watch replay gives the same session and sequence separate host identities across reconnects", async () => {
  await receiver("vm");
  await localConfig({ a: host("pi5"), b: host("vm") });
  const sessionId = "3aaad00d-0000-4000-8000-000000000000";
  const questionId = "a8beac39-f719-48fd-b6ec-9f7d8c218132";
  const at = new Date().toISOString();
  for (const ssh of ["pi5", "vm"]) {
    const home = join(dir, ssh);
    await mkdir(join(home, "sessions"), { recursive: true });
    await mkdir(join(home, "turns"), { recursive: true });
    await json(join(home, "sessions", `${sessionId}.json`), {
      session: {
        id: sessionId,
        status: "completed",
        dispatcher: "fixture",
        eventWatermark: 3,
        target: "fixture",
        cwd: home,
        startedAt: at,
        finishedAt: at,
      },
    });
    const journal = [
      { type: "question_asked", questionId, at, number: 0, seq: 1 },
      {
        type: "future_caller_detail",
        detail: "private-future",
        at,
        number: 0,
        seq: 2,
      },
      {
        type: "question_closed",
        questionId,
        reason: "cancelled",
        at,
        number: 0,
        seq: 3,
      },
    ];
    await writeFile(
      join(home, "turns", `${sessionId}.ndjson`),
      `${journal.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
  }
  const collected = [];
  for (const hostAlias of ["a", "b", "a"]) {
    const output = await run([
      "sessions",
      "watch",
      "--id",
      sessionId,
      "--host",
      hostAlias,
    ]);
    expect(output).not.toContain("private-future");
    const events = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => Number.isSafeInteger(entry.seq));
    expect(events).toMatchObject([
      { type: "question_asked", host: hostAlias, sessionId, seq: 1 },
      { type: "question_closed", host: hostAlias, sessionId, seq: 3 },
    ]);
    collected.push(
      ...events.map(({ host, sessionId, seq }) =>
        [host, sessionId, seq].join("/"),
      ),
    );
  }
  expect(collected).toHaveLength(6);
  expect(new Set(collected).size).toBe(4);
});
