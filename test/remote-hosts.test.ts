import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  watch,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hostDiagnostic } from "../src/commands/hosts-cli.ts";
import { hostFailure } from "../src/host-status.ts";
import {
  connectExit,
  type KeySetupResult,
} from "../src/remote/connect-result.ts";
import type { KeyAgentResult } from "../src/remote/key-agent.ts";
import { probeErrorCode } from "../src/ssh.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
const root = resolve(import.meta.dir, "..");
const command = ["node", join(root, "dist/cli.js")];
const adapter = ["node", join(root, "dist/taube-test-acp.js")];
let dir: string, home: string;
const json = (path: string, data: unknown) =>
  writeFile(path, JSON.stringify(data));
function fixtureEnv(overrides: NodeJS.ProcessEnv) {
  return {
    ...process.env,
    ...detectedCallerEnv,
    TAUBE_DISPATCHER: "fixture",
    LOSOFT_TAUBE_HOME: home,
    FAKE_ROOT: dir,
    FAKE_MASTER_PID: String(process.pid),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: dir,
    SSH_AUTH_SOCK: join(dir, "agent"),
    PATH: `${dir}:${process.env.PATH}`,
    ...overrides,
  };
}
async function invoke(
  args: string[],
  overrides: NodeJS.ProcessEnv = {},
  executable = command,
) {
  const p = Bun.spawn([...executable, ...args], {
    cwd: dir,
    env: fixtureEnv(overrides),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { out, err, code };
}
async function run(args: string[], ok = true) {
  const { out, err, code } = await invoke(args);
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
async function eligibleReceiver() {
  await receiver("pi5", {
    maxSessions: 2,
    maxSessionsPerTarget: { fixture: 2 },
  });
  await json(join(dir, "pi5/auth/fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tb-"));
  home = join(dir, "local");
  await mkdir(home);
  await symlink(join(root, "test/fixtures/fake-ssh.cjs"), join(dir, "ssh"));
  await symlink(
    join(root, "test/fixtures/fake-ssh-add.cjs"),
    join(dir, "ssh-add"),
  );
  await receiver("pi5");
  await localConfig({ a: host("pi5") });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const groupAutoError =
  "Group dispatch does not support --host auto. Use --host NAME for the whole group, or dispatch each job separately with a positional target and --host auto.";
const groupDispatch = ["dispatch", "--detach", "--prompt", "x"];
const groupTargets = ["--target", "fixture", "--target=fixture"];

test.each([
  ["named with separate flags", ["--group", "pair", "--host", "auto"]],
  [
    "unnamed with inline flags and a wait",
    ["--host=auto", "--host-wait-ms=1500"],
  ],
] as const)(
  "automatic group dispatch rejects %s before placement",
  async (_, flags) => {
    await eligibleReceiver();
    const args = [
      ...groupDispatch,
      ...groupTargets,
      "--host-label",
      "build",
      ...flags,
    ];
    const text = await invoke(args);
    expect(text).toEqual({
      code: 1,
      out: "",
      err: `taube: ${groupAutoError}\n`,
    });
    const structured = await invoke([...args, "--output=json"]);
    expect(structured.code).toBe(1);
    expect(JSON.parse(structured.out)).toEqual({
      sessionId: null,
      promptDelivered: false,
      resultFile: null,
      resultFileSource: null,
      reportedModelSource: "unavailable",
      status: "failed",
      exitCode: 1,
      error: groupAutoError,
      errorCode: "group_auto_unsupported",
      text: "",
    });
    expect(await readdir(dir)).not.toContain("calls");
    expect(await readdir(home)).toEqual(["config.json"]);
  },
);

test.each([
  [["--target", "fixture"], "Provide at least two --target specifications."],
  [
    ["--target", "fixture,bad=x", "--target", "fixture"],
    "Invalid or duplicate --target field: bad=x.",
  ],
  [[...groupTargets, "--group", "bad/name"], "Invalid --group name."],
] as const)(
  "automatic group dispatch preserves syntax validation for %j",
  async (flags, error) => {
    expect(
      await run([...groupDispatch, "--host=auto", ...flags], false),
    ).toContain(error);
    expect(await readdir(dir)).not.toContain("calls");
  },
);

test("remote groups use a named host and positional dispatches can use automatic placement", async () => {
  await eligibleReceiver();
  const single = await dispatch("--host=auto", "--host-label=build");
  expect(single).toMatchObject({ host: "a", status: "completed" });
  const group = await call(
    ...groupDispatch,
    ...groupTargets,
    "--group",
    "pair",
    "--host",
    "a",
  );
  expect(group).toMatchObject({ group: "pair", status: "registered" });
  const { sessions } = await call(
    "sessions",
    "wait",
    "--group",
    "pair",
    "--host",
    "a",
  );
  expect(sessions).toHaveLength(2);
  for (const session of sessions)
    expect(session).toMatchObject({ host: "a", status: "completed" });
});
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
  expect(await call("hosts", "connect", "a", "--no-check", "--json")).toEqual({
    host: "a",
    status: "connected",
    persist: "8h",
    check: null,
    keyAgent: { status: "skipped" },
    keySetup: { status: "skipped" },
  });
  const open = (await log()).find((args) => args.includes("-f")) ?? [];
  expect(open).not.toContain("BatchMode=yes");
  expect(open).not.toContain("AddKeysToAgent=yes");
  for (const option of [
    "BatchMode=no",
    "ControlMaster=yes",
    "ControlPersist=8h",
    "ServerAliveInterval=30",
    "ServerAliveCountMax=3",
  ])
    expect(open).toContain(option);
  expect(
    (await call("hosts", "connect", "a", "--no-check", "--json")).status,
  ).toBe("already_connected");
  expect(open.find((o) => o.startsWith("ControlPath="))).toBe(
    (await log()).at(-1)?.find((o) => o.startsWith("ControlPath=")),
  );
  expect((await call("hosts", "disconnect", "a", "--json")).status).toBe(
    "disconnected",
  );
  expect((await log()).at(-1)).toContain("stop");
  expect((await call("hosts", "disconnect", "a", "--json")).status).toBe(
    "not_connected",
  );
  expect(
    await run(["hosts", "connect", "a", "--no-check", "--persist", "30m"]),
  ).toContain("idle for 30m");
  expect(await master()).toContain("ControlPersist=30m");
  expect(
    (await call("hosts", "disconnect", "a", "--force", "--json")).status,
  ).toBe("disconnected");
  expect((await log()).at(-1)).toContain("exit");
  expect(
    await run(["hosts", "connect", "a", "--no-check", "--persist", "forever"]),
  ).toContain("until it closes");
  expect(await master()).toContain("ControlPersist=yes");
  await call("hosts", "disconnect", "a", "--json");
  // A batch probe creates a separate transient master.
  await call("hosts", "--json");
  expect(
    (await call("hosts", "connect", "a", "--no-check", "--json")).status,
  ).toBe("connected");
  expect((await log()).at(-2)).toContain("-f");
  expect(await master()).toContain("ControlPersist=8h");
  for (const bad of ["soon", "0", "0s"])
    expect(
      await run(
        ["hosts", "connect", "a", "--no-check", "--persist", bad],
        false,
      ),
    ).toContain("--persist");
  expect(await run(["hosts", "connect", "nope"], false)).toContain(
    "Unknown host nope",
  );
});
const connectArgs = ["hosts", "connect", "a", "--no-check", "--json"];
const agentState = (state: string) =>
  writeFile(join(dir, "agent-state"), state);
const masterOptions = () => readFile(join(dir, "master-pi5"), "utf8");

test("authorized retention opens one master and repeated connects succeed under set -e", async () => {
  const { out, err, code } = await invoke(
    [command[1]],
    { FAKE_AGENT_AUTH: "load" },
    [
      "bash",
      "-ec",
      'node "$1" hosts connect a --add-key --no-check --json; node "$1" hosts connect a --add-key --no-check --json',
      "fixture",
    ],
  );
  expect(code, err).toBe(0);
  expect(
    out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    {
      host: "a",
      status: "connected",
      persist: "8h",
      check: null,
      keyAgent: { status: "ready" },
      keySetup: { status: "skipped" },
    },
    {
      host: "a",
      status: "already_connected",
      persist: "8h",
      check: null,
      keyAgent: { status: "unknown" },
      keySetup: { status: "skipped" },
    },
  ]);
  expect(await masterOptions()).toContain("AddKeysToAgent=yes");
  expect(await masterOptions()).not.toContain("ForwardAgent");
  expect(
    (await readFile(join(dir, "events"), "utf8")).match(/^fresh /gm),
  ).toHaveLength(1);
  expect(out + err).not.toMatch(/PRIVATE-FIXTURE|SHA256:/);
  await agentState("dead");
  const { out: next, code: exit } = await invoke([...connectArgs, "--add-key"]);
  expect(exit).toBe(0);
  expect(JSON.parse(next)).toMatchObject({
    status: "already_connected",
    keyAgent: { status: "unavailable" },
  });
  expect((await call(...connectArgs)).keyAgent).toEqual({ status: "skipped" });
});

test("a retained agent key authenticates an explicit reconnect after the master drops", async () => {
  const args = [...connectArgs, "--add-key"];
  const first = await invoke(args, { FAKE_AGENT_AUTH: "load" });
  expect(first.code, first.err).toBe(0);
  expect(JSON.parse(first.out).keyAgent).toEqual({ status: "ready" });

  await unlink(join(dir, "master-pi5"));
  const lost = await run(["sessions", "list", "--host", "a"], false);
  expect(lost).toContain("connection_lost");
  const events = () => readFile(join(dir, "events"), "utf8");
  expect((await events()).match(/^auth pi5$/gm)).toHaveLength(1);

  const reconnect = await invoke(args, { FAKE_AGENT_AUTH: "agent-only" });
  expect(reconnect.code, reconnect.err).toBe(0);
  expect(JSON.parse(reconnect.out)).toMatchObject({
    status: "connected",
    keyAgent: { status: "ready" },
  });
  expect((await events()).match(/^auth pi5$/gm)).toHaveLength(2);
});

test.each([
  ["multiple", "match", "ready", 0],
  ["unrelated", "match", "unknown", 0],
  ["match", "unknown", "unknown", 0],
  ["match", "certificate", "unknown", 0],
  ["match", "fallback", "unknown", 0],
  ["match", "partial", "unknown", 0],
  ["match", "password", "unknown", 0],
  ["match", "injected", "unknown", 0],
  ["match", "wrong-pid", "unknown", 0],
  ["match", "wrong-function", "unknown", 0],
  ["match", "embedded-line", "unknown", 0],
  ["match", "duplicate-completion", "unknown", 0],
  ["empty", "fail", "unknown", 1],
  ["empty", "vanish", "unavailable", 1],
  ["dead", "match", "unavailable", 0],
] as const)(
  "retention with %s inventory and %s authentication reports %s",
  async (inventory, auth, status, exit) => {
    await agentState(inventory);
    const { out, err, code } = await invoke([...connectArgs, "--add-key"], {
      FAKE_AGENT_AUTH: auth,
    });
    expect(code, err).toBe(exit);
    expect(JSON.parse(out)).toEqual({
      host: "a",
      status: "connected",
      persist: "8h",
      check: null,
      keyAgent: { status, ...(exit ? { errorCode: "key_add_failed" } : {}) },
      keySetup: { status: "skipped" },
    });
    expect(out + err).not.toMatch(/PRIVATE-FIXTURE|SHA256:/);
    if (inventory === "dead")
      expect(await masterOptions()).not.toContain("AddKeysToAgent=yes");
    expect((await call(...connectArgs)).status).toBe("already_connected");
  },
);

test("configured policy and alternate agent keep their own lifetimes", async () => {
  await agentState("match");
  const { out, err, code } = await invoke(
    [...connectArgs, "--add-key", "--persist", "forever"],
    {
      FAKE_AGENT_POLICY: "3600",
      FAKE_EFFECTIVE_AGENT: "$FIXTURE_AGENT",
      FIXTURE_AGENT: join(dir, "agent"),
      SSH_AUTH_SOCK: join(dir, "unused-agent"),
    },
  );
  expect(code, err).toBe(0);
  expect(JSON.parse(out).keyAgent).toEqual({ status: "ready" });
  expect(await masterOptions()).toContain("ControlPersist=yes");
  expect(await masterOptions()).not.toContain("AddKeysToAgent=");
  await agentState("empty");
  const repeat = await call(...connectArgs, "--add-key");
  expect(repeat).toMatchObject({
    status: "already_connected",
    keyAgent: { status: "unknown" },
  });
  const control = await readdir(join(home, "ssh"));
  const socket = control.find((name) => /^[a-f0-9]{20}$/.test(name));
  expect(socket).toBeDefined();
  await unlink(join(home, "ssh", socket ?? ""));
  await agentState("match");
  const { out: replacement, code: replacementExit } = await invoke(
    [...connectArgs, "--add-key"],
    { FAKE_SSH_JUMP: "1" },
  );
  expect(replacementExit).toBe(0);
  expect(JSON.parse(replacement)).toMatchObject({
    status: "connected",
    keyAgent: { status: "unknown" },
  });
});

test("text reports inconclusive readiness and transport failures retain their exit", async () => {
  const args = ["hosts", "connect", "a", "--add-key", "--no-check"];
  await agentState("unrelated");
  const { out, code } = await invoke(args);
  expect(code).toBe(0);
  expect(out).toContain(
    "SSH agent: unknown. The SSH connection remains available.",
  );
  expect(out).toContain("taube hosts connect a --add-key");
  await agentState("dead");
  const { out: unavailable, code: unavailableExit } = await invoke(args);
  expect(unavailableExit).toBe(0);
  expect(unavailable).toContain(
    "SSH agent: unavailable. The SSH connection remains available.",
  );

  await localConfig({ denied: host("denied") });
  const {
    out: denied,
    err: diagnostic,
    code: deniedExit,
  } = await invoke([
    "hosts",
    "connect",
    "denied",
    "--json",
    "--add-key",
    "--no-check",
  ]);
  expect(deniedExit).toBe(1);
  expect(denied).toBe("");
  expect(diagnostic).toContain("ssh exited 255");
});

const keyOffer = "Keep the key for a in the SSH agent? [y/N]";

async function terminalConnect(answer: string, env: NodeJS.ProcessEnv = {}) {
  let output = "";
  let answered = false;
  const child = Bun.spawn([...command, ...connectArgs], {
    cwd: dir,
    env: fixtureEnv(env),
    timeout: scaled(15_000),
    terminal: {
      data(terminal, bytes) {
        output += Buffer.from(bytes).toString();
        if (!answered && output.includes(keyOffer)) {
          answered = true;
          terminal.write(`${answer}\r`);
        }
      },
    },
  });
  try {
    expect(await child.exited, output).toBe(0);
    const line = output
      .split(/\r?\n/)
      .find((text) => text.startsWith('{"host"'));
    return { output, result: JSON.parse(line ?? "") };
  } finally {
    child.terminal?.close();
  }
}

test.each([
  ["", "skipped"],
  ["yes", "ready"],
] as const)(
  "terminal answer %j applies default-no consent",
  async (answer, status) => {
    const { output, result } = await terminalConnect(answer, {
      FAKE_AGENT_AUTH: "load",
    });
    expect(output.split(keyOffer)).toHaveLength(2);
    expect(result.keyAgent).toEqual({ status });
    expect((await masterOptions()).includes("AddKeysToAgent=yes")).toBe(
      answer === "yes",
    );
  },
);

test("terminal offer is suppressed for ambiguous or unavailable policy evidence", async () => {
  const config = join(dir, "ssh-config");
  await writeFile(config, "Host *\n  AddKeysToAgent no\n");
  const env = { FAKE_SSH_CONFIG: config };
  for (const settings of [
    env,
    { FAKE_SSH_CONFIG: join(dir, "missing") },
    { SSH_AUTH_SOCK: join(dir, "stale") },
  ]) {
    const { output, result } = await terminalConnect("yes", settings);
    expect(output).not.toContain(keyOffer);
    expect(result.keyAgent).toEqual({ status: "skipped" });
  }
  await call("hosts", "disconnect", "a", "--json");
  const { out, code: exit } = await invoke([...connectArgs, "--add-key"], env);
  expect(exit).toBe(0);
  expect(JSON.parse(out).keyAgent).toEqual({ status: "unknown" });
  expect(await masterOptions()).not.toContain("AddKeysToAgent=yes");
});

test("combined connect exit preserves independent adjunct outcomes", () => {
  const agent: KeyAgentResult[] = [
    { status: "skipped" },
    { status: "ready" },
    { status: "unknown" },
    { status: "unavailable" },
    { status: "unknown", errorCode: "key_add_failed" },
    { status: "unavailable", errorCode: "key_add_failed" },
  ];
  const setup: KeySetupResult[] = [
    { status: "skipped" },
    { status: "verified" },
    { status: "unverified" },
    { status: "failed" },
  ];
  for (const [a, keyAgent] of agent.entries())
    for (const [s, keySetup] of setup.entries())
      expect(connectExit({ keyAgent, keySetup })).toBe(
        a >= 4 || s >= 2 ? 1 : 0,
      );
});

test("a failed disconnect retains the explicit master for a later forced disconnect", async () => {
  await call("hosts", "connect", "a", "--persist", "forever", "--json");
  const failure = join(dir, "fail-disconnect-pi5");
  await writeFile(failure, "");
  const args = ["hosts", "disconnect", "a", "--json"];
  expect((await call(...args)).status).toBe("not_connected");
  expect((await call("hosts", "connect", "a", "--json")).status).toBe(
    "already_connected",
  );
  await rm(failure);
  expect((await call(...args, "--force")).status).toBe("disconnected");
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  const checks = calls.filter(
    (entry) =>
      entry.includes("-N") ||
      (entry.includes("-O") &&
        ["stop", "exit"].some((op) => entry.includes(op))),
  );
  expect(checks).toHaveLength(3);
  const socketOptions = checks.map((entry) =>
    entry.find((arg) => arg.startsWith("ControlPath=")),
  );
  expect(new Set(socketOptions).size).toBe(1);
});

test("reconnecting replaces a dead explicit binding and removes its stale socket", async () => {
  const args = ["hosts", "connect", "a", "--json"];
  await call(...args);
  const socketDir = join(home, "ssh");
  const markerName = (await readdir(socketDir)).find((name) =>
    name.endsWith(".connected"),
  );
  if (!markerName) throw new Error("Missing connected marker");
  const marker = join(socketDir, markerName);
  const dead = JSON.parse(await readFile(marker, "utf8")).socketName;
  await rm(join(dir, "master-pi5"));
  expect((await call(...args)).status).toBe("connected");
  expect(JSON.parse(await readFile(marker, "utf8")).socketName).not.toBe(dead);
  expect(await readdir(socketDir)).not.toContain(dead);
});

test("shared SSH channel refusal stops relays and dispatch after one SSH request", async () => {
  await call("hosts", "connect", "a", "--json");
  const marker = join(dir, "refuse-channel-pi5");
  await writeFile(marker, "");
  const output = await run(["sessions", "list", "--host", "a"], false);
  expect(output).toContain("ssh_channel_refused");
  expect(output).toContain("batch waits");
  const { hosts } = await call("hosts", "--json");
  expect(hosts.find((h: { name: string }) => h.name === "a")).toMatchObject({
    errorCode: "ssh_channel_refused",
    fix: { command: null },
  });
  const dispatch = await invoke([
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt",
    "overflow",
    "--output",
    "json",
  ]);
  expect(dispatch.code).toBe(1);
  expect(dispatch.out.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(dispatch.out)).toMatchObject({
    sessionId: null,
    status: "failed",
    errorCode: "ssh_channel_refused",
    fix: { message: expect.stringContaining("batch waits"), command: null },
  });
  const placement = await run(
    [
      "dispatch",
      "fixture",
      "--host",
      "auto",
      "--host-label",
      "build",
      "--prompt",
      "overflow",
    ],
    false,
  );
  expect(placement).toContain("a: ssh_channel_refused");
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  const commands = calls.filter((args) => args.at(-2) === "pi5");
  expect(commands).toHaveLength(4);
  for (const args of commands) expect(args).toContain("ProxyCommand=false");
  expect(commands.some((args) => args.at(-1)?.includes("'dispatch'"))).toBe(
    false,
  );
  await writeFile(marker, "dispatch");
  const refusedDispatch = await run(
    ["dispatch", "fixture", "--host", "a", "--prompt", "overflow"],
    false,
  );
  expect(refusedDispatch).toContain("ssh_channel_refused");
  const attempts = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args.at(-1)?.includes("'dispatch'"));
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toContain("ProxyCommand=false");
  await rm(marker);
  expect(
    await run(["dispatch", "fixture", "--host", "a", "--prompt", "recovered"]),
  ).toBe("test-acp: recovered");
});

test("dispatch keeps its binding when the master changes after preflight", async () => {
  await call("hosts", "connect", "a", "--json");
  const socketDir = join(home, "ssh");
  const markerName = (await readdir(socketDir)).find((name) =>
    name.endsWith(".connected"),
  );
  if (!markerName) throw new Error("Missing connected marker");
  const replaceBinding = `require("fs").writeFileSync(${JSON.stringify(join(socketDir, markerName))},
    JSON.stringify("0123456789abcdef0123"))`;
  await localConfig({
    a: {
      ssh: "pi5",
      command: [
        "sh",
        "-c",
        `node -e '${replaceBinding}' && exec "$@"`,
        "receiver",
        ...command,
      ],
    },
  });
  const output = await run(
    ["dispatch", "fixture", "--host", "a", "--prompt", "once"],
    false,
  );
  expect(output).toContain("connection_lost");
  expect(await readFile(join(dir, "calls"), "utf8")).not.toContain(
    "'dispatch'",
  );
});

test("a lost explicit master cannot fall through to a fresh connection", async () => {
  await call("hosts", "connect", "a", "--json");
  await rm(join(dir, "master-pi5"));
  const output = await run(["sessions", "list", "--host", "a"], false);
  expect(output).toContain("connection_lost");
  const calls = await readFile(join(dir, "calls"), "utf8");
  expect(calls).not.toContain("'sessions'");
});

test("an ambiguous SSH exit leaves the remote outcome open without retry", async () => {
  const started = join(dir, "pi5", "started");
  await localConfig({
    a: {
      ssh: "pi5",
      command: ["sh", "-c", `printf 'start\\n' >> "${started}"; exit 255`],
    },
  });
  await call("hosts", "connect", "a", "--json");
  const output = await run(["sessions", "list", "--host", "a"], false);
  expect(output).toContain("unreachable: ssh exited 255");
  expect(output).not.toContain("ssh_channel_refused");
  expect(await readFile(started, "utf8")).toBe("start\n");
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
    availability: "installed",
    installedOnlyEligible: true,
    launcherSource: "user-config",
    authenticated: null,
  });
  expect(hosts[1].status.slots).toEqual({ limit: null, free: null, used: 0 });
  expect(hosts[2]).toMatchObject({
    reachable: false,
    error: "auth_required",
    errorCode: "auth_required",
    fix: { argv: ["taube", "hosts", "connect", "denied"], runOn: "local" },
    status: null,
  });
  expect(hosts[3].error).toContain("connection refused");
  expect(hosts[3].errorCode).toBe("unreachable");
  expect(hosts[4].compatible).toBe(false);
  expect(hosts[5].error).toContain("timeout");
  expect(hosts[5].errorCode).toBe("timeout");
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

async function dispatchFailure(
  host: string,
  target = "fixture",
  extra: string[] = [],
) {
  const { out, err, code } = await invoke([
    "dispatch",
    target,
    "--host",
    host,
    "--output",
    "json",
    "--prompt",
    "x",
    ...extra,
  ]);
  expect(code, `${host}: ${err}`).toBe(1);
  expect(out.trim().split("\n"), host).toHaveLength(1);
  const failure = JSON.parse(out);
  expect(failure).toMatchObject({ sessionId: null, status: "failed" });
  return failure;
}

test("host probes classify launcher, protocol and SSH failures", async () => {
  const launcher = async (name: string, script?: string, mode = 0o755) => {
    const path = join(dir, `launcher-${name}`);
    await mkdir(path);
    if (script)
      await writeFile(join(path, "taube"), `#!/bin/sh\n${script}\n`, { mode });
    return { ssh: `launcher-${name}` };
  };
  await localConfig({
    missing: await launcher("missing"),
    wrapper: {
      ...(await launcher("wrapper", "exit 127")),
      command: ["./taube"],
    },
    wrapper126: {
      ...(await launcher("wrapper126", "exit 126")),
      command: ["./taube"],
    },
    explicit: { ...(await launcher("explicit")), command: ["taube"] },
    internal: await launcher(
      "internal",
      "echo 'taube: command not found' >&2; exit 127",
    ),
    nonexec: await launcher("nonexec", "exit 0", 0o644),
    startup: await launcher("startup", "echo 'Node.js is too old' >&2; exit 1"),
    legacy: await launcher(
      "legacy",
      `
      if [ "$1" = "--version" ]; then echo 0.1.0; exit 0; fi
      echo 'taube: Expected command. See taube --help' >&2; exit 1
    `,
    ),
    banner: await launcher(
      "banner",
      `echo welcome; echo '{"protocolVersion":1}'`,
    ),
    malformed: host("malformed"),
    badLimit: {
      ...(await launcher(
        "bad-limit",
        `echo '{"protocolVersion":1,"status":{"slots":{"limit":"2","free":2,"used":0},"targetSlots":{},"targetPools":{},"adapters":[]}}'`,
      )),
      maxSessions: 2,
    },
    unknown: host("unknown"),
    changed: host("changed"),
    unverified: host("unverified"),
    slow: host("slow"),
  });
  const expected = {
    missing: "taube_failed",
    explicit: "remote_command_failed",
    wrapper126: "remote_command_failed",
    wrapper: "remote_command_failed",
    internal: "taube_failed",
    nonexec: "taube_failed",
    startup: "taube_failed",
    legacy: "incompatible_protocol",
    banner: "invalid_host_info",
    malformed: "invalid_host_info",
    badLimit: "invalid_host_info",
    unknown: "host_key_unknown",
    changed: "host_key_changed",
    unverified: "host_key_verification_failed",
    slow: "timeout",
  };
  const { hosts } = await call("hosts", "--json");
  const byName = Object.fromEntries(
    hosts.map((h: { name: string }) => [h.name, h]),
  );
  const destinations = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as string[]).at(-2));
  for (const name of ["launcher-missing", "unknown", "changed", "unverified"])
    expect(
      destinations.filter((destination) => destination === name),
    ).toHaveLength(1);
  for (const [name, code] of Object.entries(expected)) {
    expect(byName[name].errorCode, `${name}: ${byName[name].error}`).toBe(code);
    if (name !== "unknown") expect(byName[name].fix).toBeNull();
  }
  expect(byName.legacy).toMatchObject({
    taubeVersion: "0.1.0",
    error: null,
    fix: null,
  });
  expect(byName.unknown).toMatchObject({
    error: "host_key_unknown",
    fix: { argv: ["taube", "hosts", "connect", "unknown"], runOn: "local" },
  });
  expect(byName.changed.error).toBe("host_key_unknown");
  const output = await run(["hosts"]);
  expect(output).toContain("Use a compatible Taube receiver on legacy.");
  expect(output).toContain(
    "invalid_host_info: Check the receiver's host-info output",
  );
  expect(byName.malformed.error).toBe("Invalid host info status");
  expect(byName.badLimit.error).toBe("Invalid host info status");
  expect(output).toContain("verify the host fingerprint independently");
  expect(output).toContain("hosts.wrapper.command");
  await Promise.all(
    Object.entries(expected).map(async ([name, code]) => {
      expect((await dispatchFailure(name)).errorCode).toBe(code);
    }),
  );
});

test("confirmed launcher absence and reserved host errors use synthetic evidence", () => {
  const name = "receiver";
  const evidence = {
    code: 127,
    stderr: "taube: command not found",
    timedOut: false,
  };
  const error = "unreachable: taube: command not found";
  expect(probeErrorCode({ ssh: name }, evidence)).toBe("taube_failed");
  const code = probeErrorCode(
    { ssh: name },
    { ...evidence, defaultLauncher: "absent" },
  );
  expect(code).toBe("taube_missing");
  expect(
    probeErrorCode(
      { ssh: name, command: ["taube"] },
      { ...evidence, defaultLauncher: "absent" },
    ),
  ).toBe("remote_command_failed");
  const result = hostFailure(name, code, error);
  expect(result).toMatchObject({
    error,
    errorCode: "taube_missing",
    fix: null,
  });
  expect(hostDiagnostic({ name, ...result })).toBe(
    "Taube was not found on receiver. Install a compatible Taube CLI on the host or configure hosts.receiver.command.",
  );
  for (const reserved of [
    "connection_lost",
    "admission_unsupported",
  ] as const) {
    expect(hostFailure(name, reserved, error)).toMatchObject({
      errorCode: reserved,
      fix: null,
    });
  }
  const local = hostFailure("local", "preflight_failed", "inspection failed");
  expect(hostDiagnostic({ name: "local", ...local })).toContain(
    "preflight_failed: Check the local Taube configuration",
  );
});

test("remote dispatch serializes configuration, argument and fallback preflight codes once", async () => {
  expect((await dispatchFailure("unknown")).errorCode).toBe("unknown_host");
  expect((await dispatchFailure("")).errorCode).toBe("invalid_arguments");
  for (const args of [["--repo", "X"], ["--ref", "main"], ["--repo="]]) {
    const failure = await dispatchFailure("local", "fixture", args);
    expect(failure.errorCode).toBe("invalid_arguments");
    expect(failure.error).toContain("Use --repo URL and --ref REF together");
  }
  expect(
    (await dispatchFailure("a", "fixture", ["--prompt-file", "prompt.txt"]))
      .errorCode,
  ).toBe("invalid_arguments");
  expect(
    (await dispatchFailure("a", "fixture", ["--permission-mode", "caller"]))
      .errorCode,
  ).toBe("invalid_arguments");
  expect(
    (
      await dispatchFailure("auto", "fixture", [
        "--host-label",
        "never-matches",
      ])
    ).errorCode,
  ).toBe("preflight_failed");
  const { out, code } = await invoke([
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--output",
    "json",
    "--prompt-file",
    "no-such-prompt",
  ]);
  expect(code).toBe(1);
  expect(out.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(out)).toMatchObject({
    errorCode: "preflight_failed",
    sessionId: null,
    status: "failed",
  });
  await writeFile(join(home, "config.json"), "{");
  expect((await dispatchFailure("a")).errorCode).toBe("invalid_config");
});

test("dispatch reports an unknown target or invalid local arguments once", async () => {
  const failure = await dispatchFailure("a", "not-a-known-target");
  expect(failure.errorCode).toBe("target_unknown");
  expect(failure.error).toContain("Unknown target not-a-known-target");

  await localConfig(
    { a: host("pi5") },
    { agents: { fixture: { argv: adapter } } },
  );
  const local = await dispatchFailure("local", "fixture", [
    "--prompt-file",
    "also-a-prompt",
  ]);
  expect(local.errorCode).toBe("invalid_arguments");
  expect(local.error).toContain("--prompt-file");
});

test("an unavailable adapter has a host-side fix and leaves other targets usable", async () => {
  await localConfig({
    partial: host("partial"),
    legacy: host("partial-legacy"),
  });
  const { hosts } = await call("hosts", "--json");
  expect(hosts[1]).toMatchObject({
    errorCode: null,
    fix: null,
    status: {
      adapters: [
        {
          id: "codex",
          available: true,
          availability: "installed",
          launcherSource: "path",
          installedOnlyEligible: true,
        },
        {
          id: "claude",
          available: false,
          availability: "install-required",
          launcherSource: "unavailable",
          installedOnlyEligible: false,
          errorCode: "adapter_missing",
          fix: { argv: ["taube", "install", "claude", "npx"], runOn: "host" },
        },
        {
          id: "pi-acp",
          available: false,
          errorCode: "adapter_missing",
          fix: null,
        },
      ],
    },
  });
  expect(hosts[1].status.adapters[0].errorCode).toBeUndefined();
  expect(hosts[2]).toMatchObject({ errorCode: null, fix: null });
  expect(hosts[2].status.adapters).toEqual([
    { id: "codex", available: true, authenticated: true },
    { id: "claude", available: false, authenticated: null },
  ]);
  expect((await call("hosts", "--json")).hosts).toEqual(hosts);
  expect(
    await call(
      "dispatch",
      "claude",
      "--host",
      "legacy",
      "--output",
      "json",
      "--prompt",
      "x",
    ),
  ).toMatchObject({
    host: "legacy",
    status: "completed",
  });
  expect((await dispatchFailure("partial", "claude")).errorCode).toBe(
    "adapter_missing",
  );
  expect(await run(["hosts"])).toContain("taube install claude npx");
  expect(
    await call(
      "dispatch",
      "codex",
      "--host",
      "partial",
      "--output",
      "json",
      "--prompt",
      "x",
    ),
  ).toMatchObject({
    host: "partial",
    status: "completed",
  });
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
  const { hosts } = await call("hosts", "--json");
  expect(hosts[1]).toMatchObject({
    error: null,
    errorCode: "max_sessions_mismatch",
    fix: null,
  });
  expect((await dispatchFailure("a")).errorCode).toBe("max_sessions_mismatch");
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
  expect(a.worktree.dirtyAtStart).toBe(false);
  expect(b.worktree.dirtyAtStart).toBe(false);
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
async function dirtyCheckout() {
  const checkout = join(dir, "checkout");
  await git(dir, "init", "-b", "main", checkout);
  await git(
    checkout,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  await writeFile(join(checkout, "untracked"), "local edit");
  expect(await git(checkout, "status", "--porcelain")).toBe("?? untracked");
  return checkout;
}
test("auto placement on the local host reports a dirty checkout", async () => {
  const checkout = await dirtyCheckout();
  await receiver("local", { hosts: {} });
  await json(join(home, "auth/fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
  const result = await call(
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--cwd",
    checkout,
    "--worktree=local",
    "--prompt",
    "test",
    "--output",
    "json",
  );
  expect(result.worktree.dirtyAtStart).toBe(true);
});
test("SSH-forwarded worktrees report false from a dirty receiver checkout", async () => {
  const checkout = await dirtyCheckout();
  const base = await git(checkout, "rev-parse", "HEAD");
  const result = await dispatch(
    "--cwd",
    checkout,
    "--worktree=ssh",
    "--worktree-base",
    "main",
  );
  expect(result.worktree).toMatchObject({
    base,
    baseRef: "main",
    dirtyAtStart: false,
  });
  const { participants } = await call(
    "dispatch",
    "--host",
    "a",
    "--cwd",
    checkout,
    "--target",
    "fixture",
    "--target",
    "fixture",
    "--detach",
    "--worktree",
    "--prompt",
    "group fixture",
  );
  expect(participants).toHaveLength(2);
  for (const member of participants) {
    expect(member.worktree).toMatchObject({ base, dirtyAtStart: false });
    const { sessions } = await call(
      "sessions",
      "wait",
      member.sessionId,
      "--host",
      "a",
    );
    expect(sessions[0]).toMatchObject({
      status: "completed",
      worktree: { dirtyAtStart: false },
    });
  }
});
test(
  "ten concurrent admissions share two labelled receivers within their target limits",
  async () => {
    const release = join(dir, "release-turns");
    const calls = join(dir, "calls");
    for (const dest of ["pi5", "vm"]) {
      await receiver(dest, {
        maxSessions: 8,
        maxSessionsPerTarget: { fixture: 5 },
        agents: {
          fixture: {
            argv: [
              "env",
              `TAUBE_TEST_SEND_RELEASE=${release}`,
              `TAUBE_TEST_SEND_TRACE=${join(dir, "turns")}`,
              "node",
              join(root, "fixtures/session-send-agent.ts"),
            ],
          },
        },
      });
      await json(join(dir, dest, "auth/fixture.json"), {
        authenticated: true,
        checkedAt: new Date().toISOString(),
      });
    }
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
      "hold initial turn",
    ];
    const receipts = await Promise.all(
      Array.from({ length: 10 }, () => call(...args)),
    );
    let waiting: ReturnType<typeof call>;
    try {
      expect(receipts.filter((r) => r.host === "a")).toHaveLength(5);
      expect(receipts.filter((r) => r.host === "b")).toHaveLength(5);
      expect(receipts.every((r) => r.queue?.pool === r.host)).toBe(true);
      expect(await run(args, false)).toContain("No eligible host");
      const previousCalls = (await readFile(calls, "utf8")).length;
      const signal = AbortSignal.timeout(scaled(20000));
      const changes = watch(calls, { signal });
      waiting = call(
        ...args.filter((a) => a !== "--detach"),
        "--host-wait-ms",
        String(scaled(20000)),
        "--output",
        "json",
      );
      // The third probe starts a second placement attempt across the two hosts.
      for await (const _event of changes) {
        const probes = (await readFile(calls, "utf8"))
          .slice(previousCalls)
          .split("\n")
          .filter(
            (line) =>
              line.includes("_inspect-host-v1") || line.includes("host-info"),
          );
        if (probes.length > 2) break;
      }
    } finally {
      await writeFile(release, "");
    }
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
    expect((await waiting).status).toBe("completed");
  },
  scaled(60000),
);

test("receiver selects latest and the advertised mode in its worktree", async () => {
  await receiver("project-only");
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
    { a: host("project-only") },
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
  expect(await readFile(join(dir, "calls"), "utf8")).toContain(
    "TAUBE_TRACK_SESSIONS='[]'",
  );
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

test("protocol 1 inventory retains legacy flags but automatic placement needs launch evidence", async () => {
  const legacy = JSON.parse(
    await readFile(join(root, "test/fixtures/host-info-v1.json"), "utf8"),
  );
  const slots = { limit: null, free: null, used: 0 };
  Object.assign(legacy.status, {
    slots,
    targetPools: { codex: "codex" },
    targetSlots: { codex: slots },
    freeMemoryBytes: 1,
  });
  await localConfig({
    legacy: {
      ...host("pi5"),
      command: [
        "node",
        "-e",
        `console.log(${JSON.stringify(JSON.stringify(legacy))})`,
        "--",
      ],
    },
  });
  for (let i = 0; i < 2; i++) {
    const info = await call("hosts", "--json");
    expect(info.hosts[1].compatible).toBe(true);
    expect(info.hosts[1].status.adapters).toEqual(legacy.status.adapters);
  }
  expect(await run(["hosts"])).toContain("claude login");
  expect(
    await run(
      [
        "dispatch",
        "codex",
        "--host",
        "auto",
        "--host-label",
        "unix",
        "--prompt",
        "x",
      ],
      false,
    ),
  ).toContain("No eligible host");
});

test("passive inventory is read-only on a cold home and never uses a transient master", async () => {
  const cold = join(dir, "absent", "local");
  const { out, err, code } = await invoke(["hosts", "--passive", "--json"], {
    LOSOFT_TAUBE_HOME: cold,
  });
  expect(code, err).toBe(0);
  expect(JSON.parse(out)).toMatchObject({
    schemaVersion: 1,
    capabilities: { generationBoundSessions: false },
    hosts: [{ name: "local", connection: null, probeStatus: "not_probed" }],
  });
  expect(await readdir(dir)).not.toContain("absent");
  const result = await call("hosts", "--passive", "--json");
  expect(result.hosts[1]).toMatchObject({
    name: "a",
    connection: "none",
    masterGeneration: null,
    probeStatus: "not_probed",
    reachable: null,
    compatible: null,
    taubeVersion: null,
    status: null,
    error: null,
    errorCode: null,
    fix: null,
  });
  expect(await readdir(home)).toEqual(["config.json"]);
  expect(await readdir(dir)).not.toContain("calls");
  // The old publisher could cache a speculative install fix.
  await json(join(home, "host-status.json"), {
    key: JSON.stringify([3, { a: host("pi5") }]),
    rows: [
      {
        observation: {
          name: "a",
          errorCode: "taube_missing",
          fix: { argv: ["npm", "install", "-g", "taube"], runOn: "host" },
        },
        generationAtProbe: null,
        observedAt: Date.now(),
      },
    ],
  });
  expect((await call("hosts", "--json")).hosts[1]).toMatchObject({
    connection: "none",
    errorCode: null,
    fix: null,
  });
  expect(await readFile(join(dir, "events"), "utf8")).toContain(
    "fresh pi5\nauth pi5\ncommand pi5",
  );
  expect(
    (await call("hosts", "--passive", "--json")).hosts.map(
      (h: { probeStatus: string }) => h.probeStatus,
    ),
  ).toEqual(["probed", "not_probed"]);
  expect((await call("hosts", "--connected", "--json")).hosts).toEqual([]);
  expect(await run(["hosts", "--connected"])).toBe("");
  expect(await run(["hosts", "--passive", "--connected"])).toBe("");
});

test("passive filtering only checks local mux and preserves the active cache", async () => {
  await localConfig({ a: host("partial"), b: host("down") });
  const a = async (...flags: string[]) =>
    (await call("hosts", "--json", ...flags)).hosts.find(
      (row: { name: string }) => row.name === "a",
    );
  expect((await a()).connection).toBe("none");
  await call("hosts", "connect", "a", "--no-check", "--json");
  const open = await a();
  expect(open).toMatchObject({
    connection: "open",
    probeStatus: "probed",
    status: {
      slots: { used: 0, free: null, limit: null },
      adapters: [
        { id: "codex", authenticated: true },
        expect.anything(),
        expect.anything(),
      ],
    },
  });
  expect(open.masterGeneration).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
  const cacheFile = join(home, "host-status.json");
  const saved = await readFile(cacheFile, "utf8");
  const priorEvents = await readFile(join(dir, "events"), "utf8");
  await writeFile(join(dir, "calls"), "");
  for (const flags of [["--connected"], ["--passive", "--connected"]]) {
    const result = await call("hosts", ...flags, "--json");
    expect(result.hosts).toEqual([
      expect.objectContaining({
        name: "a",
        connection: "open",
        masterGeneration: open.masterGeneration,
        probeStatus: "not_probed",
        status: null,
      }),
    ]);
    expect(await run(["hosts", ...flags])).toBe("a  open  not probed\n");
  }
  expect(await readFile(join(dir, "events"), "utf8")).toBe(priorEvents);
  expect(await readFile(cacheFile, "utf8")).toBe(saved);
  for (const field of [
    "runningSessions",
    "poolSessions",
    "placementAuth",
    "operationConfirmation",
  ])
    expect(saved).not.toContain(field);
  const calls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
  expect(calls).toHaveLength(4);
  expect(
    calls.every((line) => (JSON.parse(line) as string[]).includes("check")),
  ).toBe(true);
  await call("hosts", "disconnect", "a", "--json");
  expect((await call("hosts", "--passive", "--json")).hosts[1]).toMatchObject({
    connection: "none",
    masterGeneration: null,
    probeStatus: "not_probed",
    status: null,
  });
  await call("hosts", "connect", "a", "--no-check", "--json");
  const reconnected = await a("--passive");
  expect(reconnected.masterGeneration).not.toBe(open.masterGeneration);
  expect(reconnected).toMatchObject({
    connection: "open",
    probeStatus: "not_probed",
    status: null,
  });
});

test("passive inventory rejects socket replacement, malformed mux replies and changed config", async () => {
  await call("hosts", "connect", "a", "--no-check", "--json");
  for (const overrides of [
    { FAKE_MUX_RESPONSE: "Master running (pid=0)" },
    { FAKE_MUX_RESPONSE: "failed" },
    { FAKE_REPLACE_ON_CHECK: "1" },
  ]) {
    const { out, err, code } = await invoke(
      ["hosts", "--passive", "--json"],
      overrides,
    );
    expect(code, err).toBe(0);
    expect(JSON.parse(out).hosts[1]).toMatchObject({
      connection: null,
      connectionErrorCode: "connection_check_failed",
      masterGeneration: null,
    });
  }
  expect((await call("hosts", "--passive", "--json")).hosts[1].connection).toBe(
    "none",
  );
  await call("hosts", "connect", "a", "--no-check", "--json");
  await localConfig({ a: { ...host("pi5"), labels: ["changed"] } });
  expect((await call("hosts", "--passive", "--json")).hosts[1].connection).toBe(
    "none",
  );
});

test("overlong control paths are reported without creating a socket directory", async () => {
  home = join(dir, "x".repeat(90));
  await mkdir(home);
  await localConfig({ a: host("pi5") });
  const result = await call("hosts", "--passive", "--json");
  expect(result.hosts[1]).toMatchObject({
    connection: null,
    connectionErrorCode: "multiplexing_unsupported",
    masterGeneration: null,
  });
  expect(await readdir(home)).toEqual(["config.json"]);
  expect(await run(["hosts", "connect", "a"], false)).toContain(
    "multiplexing_unsupported",
  );
});

test("generation-bound flags fail closed on each remote sessions surface", async () => {
  await call("hosts", "connect", "a", "--no-check", "--json");
  const { hosts } = await call("hosts", "--connected", "--json");
  const paired = [
    "--connected-only",
    "--master-generation",
    hosts[0].masterGeneration,
  ];
  await writeFile(join(dir, "calls"), "");
  for (const subcommand of [
    "list",
    "watch",
    "turns",
    "permissions",
    "permission",
    "wait",
    "resume",
    "continue",
    "send",
    "compact",
    "stop",
    "prune",
  ]) {
    const { out, err, code } = await invoke([
      "sessions",
      subcommand,
      "--host",
      "a",
      ...paired,
      "--output",
      "json",
    ]);
    expect(code, err).toBe(1);
    expect(JSON.parse(out)).toEqual({
      errorCode: "admission_unsupported",
      fix: null,
    });
  }
  for (const flags of [
    paired,
    [...paired, "--host", "auto"],
    [...paired, "--host", "local"],
    ["--connected-only", "--host", "a"],
    ["--connected-only", "--master-generation", "bad!", "--host", "a"],
    [...paired, "--host", "a", "--repo", "."],
    ["--master-generation", "bad!", "--host", "a"],
  ]) {
    expect(await run(["sessions", "watch", ...flags], false)).not.toContain(
      "admission_unsupported",
    );
  }
  expect(
    await run(["dispatch", "codex", "--host", "a", ...paired], false),
  ).toContain("Unexpected argument");
  expect(
    await run(["sessions", "unknown", "--host", "a", ...paired], false),
  ).toContain("Unsupported generation-bound sessions subcommand");
  expect(await readFile(join(dir, "calls"), "utf8")).toBe("");
});

async function loginFixture() {
  const path = join(dir, "it's a login bin");
  await mkdir(path);
  const shell = join(dir, "login-shell");
  await writeFile(
    shell,
    '#!/bin/sh\nprintf "banner before PATH\\n"\nexport PATH="$CHECK_LOGIN_PATH"\nshift\nexec /bin/sh -c "$@"\n',
    { mode: 0o700 },
  );
  await symlink(Bun.which("node") ?? process.execPath, join(path, "node"));
  return { path, env: { SHELL: shell, CHECK_LOGIN_PATH: path } };
}

test("hosts check discovers a banner-framed login PATH and relays its exact command and environment", async () => {
  const { path, env } = await loginFixture();
  const executable = join(path, "taube");
  await symlink(command[1], executable);
  const launcher = join(path, "login-acp");
  await writeFile(launcher, `#!/bin/sh\nexec node "${adapter[1]}"\n`, {
    mode: 0o700,
  });
  await receiver("pi5", { agents: { fixture: { argv: ["login-acp"] } } });
  await localConfig({ a: { ssh: "pi5" } });
  const reply = await invoke(["hosts", "check", "a", "--json"], env);
  expect(reply.code, reply.out + reply.err).toBe(0);
  expect(JSON.parse(reply.out)).toMatchObject({
    host: "a",
    connection: "none",
    masterGeneration: null,
    errorCode: null,
    taube: {
      status: "ready",
      command: [executable],
      protocolVersion: 1,
      source: "login-path",
    },
  });
  const planPath = join(home, "hosts/a.json");
  expect((await stat(planPath)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
    schemaVersion: 1,
    ssh: "pi5",
    loginPath: path,
    command: [executable],
  });
  expect(
    (await call("hosts", "--json")).hosts[1].status.adapters,
  ).toContainEqual(expect.objectContaining({ id: "fixture", available: true }));
  expect((await dispatch()).text).toBe("test-acp: a '$HOME'\nb");
});

test("hosts check distinguishes an omitted command, an explicit default and incidental npx cache launchers", async () => {
  const { path, env } = await loginFixture();
  const cache = join(dir, "_npx/random/bin");
  await mkdir(cache, { recursive: true });
  const script = join(cache, "taube");
  await writeFile(script, '#!/bin/sh\necho side-effect >"$HOME/invoked"\n', {
    mode: 0o700,
  });
  await symlink(script, join(path, "taube"));
  const invokeCheck = () => invoke(["hosts", "check", "a", "--json"], env);
  await localConfig({ a: { ssh: "pi5" } });
  expect(JSON.parse((await invokeCheck()).out).errorCode).toBe("taube_missing");
  await localConfig({ a: { ssh: "pi5", command: ["taube"] } });
  expect(JSON.parse((await invokeCheck()).out).errorCode).toBe(
    "remote_command_failed",
  );
  await expect(stat(join(dir, "pi5/invoked"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    (await readFile(join(dir, "events"), "utf8")).match(/^command pi5$/gm),
  ).toHaveLength(2);
  const explicit = join(dir, "taube");
  await symlink(command[1], explicit);
  expect(JSON.parse((await invokeCheck()).out).taube).toMatchObject({
    status: "ready",
    command: [explicit],
    source: "configured",
  });
});

test("exact managed install wins, explicit wrappers preserve argv, and failed rechecks invalidate durably", async () => {
  const { path, env } = await loginFixture();
  const version = (await run(["--version"])).trim();
  const managed = join(dir, "pi5/.taube/cli", version, "bin");
  await mkdir(managed, { recursive: true });
  await symlink(command[1], join(managed, "taube"));
  await symlink(command[1], join(path, "taube"));
  const check = () => invoke(["hosts", "check", "a", "--json"], env);
  await localConfig({ a: { ssh: "pi5" } });
  expect(JSON.parse((await check()).out).taube).toMatchObject({
    command: [join(managed, "taube")],
    source: "versioned",
  });
  const wrapper = join(dir, "wrapper");
  const writeWrapper = (body: string) =>
    writeFile(wrapper, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  await writeWrapper(`[ "$1" = "argument with spaces" ] || exit 8
shift
exec node "${command[1]}" "$@"`);
  await localConfig({
    a: { ssh: "pi5", command: ["wrapper", "argument with spaces"] },
  });
  expect(JSON.parse((await check()).out).taube).toMatchObject({
    status: "ready",
    command: [wrapper, "argument with spaces"],
    source: "configured",
  });
  await chmod(wrapper, 0o600);
  expect(JSON.parse((await check()).out).errorCode).toBe(
    "remote_command_failed",
  );
  expect(
    JSON.parse(await readFile(join(home, "hosts/a.json"), "utf8")),
  ).toMatchObject({ invalid: true });
  const failed = await invoke(["sessions", "list", "--host", "a"], env);
  expect(failed.code).toBe(1);
  expect(failed.err).toContain("remote_command_failed");
  await chmod(wrapper, 0o700);
  expect(JSON.parse((await check()).out).taube.status).toBe("ready");
  expect((await invoke(["sessions", "list", "--host", "a"], env)).code).toBe(0);
});

test("connect retains transport success when admission is disabled and no-check skips all adjuncts", async () => {
  for (const status of ["connected", "already_connected"]) {
    expect(await call("hosts", "connect", "a", "--json")).toMatchObject({
      host: "a",
      status,
      persist: "8h",
      check: {
        connection: "open",
        errorCode: "admission_unsupported",
        taube: { status: "failed" },
      },
    });
  }
  expect(
    await call("hosts", "connect", "a", "--no-check", "--json"),
  ).toMatchObject({ check: null });
  const before = await readFile(join(dir, "calls"), "utf8");
  expect(
    await run(["hosts", "connect", "a", "--no-check", "--install"], false),
  ).toContain("cannot be combined");
  expect(await readFile(join(dir, "calls"), "utf8")).toBe(before);
  expect(await readFile(join(dir, "events"), "utf8")).toBe(
    "fresh pi5\nauth pi5\n",
  );
  expect(
    (await call("sessions", "list", "--host", "a", "--all", "--output", "json"))
      .sessions,
  ).toEqual([]);
  expect(await readFile(join(dir, "events"), "utf8")).toBe(
    "fresh pi5\nauth pi5\ncommand pi5\n",
  );
});

test("opaque compatible launchers are available explicitly and never auto-invoked for placement", async () => {
  const { env } = await loginFixture();
  const launcher = join(dir, "older");
  const info = JSON.parse(
    await readFile(join(root, "test/fixtures/host-info-v1.json"), "utf8"),
  );
  Object.assign(info.status, {
    slots: { used: 0, limit: null, free: null },
    targetSlots: {},
    targetPools: {},
  });
  await writeFile(
    launcher,
    `#!/bin/sh
echo invoked >>"$HOME/legacy-invocations"
case "$1" in
  --version) echo 0.7.9 ;;
  host-info) printf '%s\\n' '${JSON.stringify(info)}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  await localConfig({ a: { ...host("pi5"), command: [launcher] } });
  const check = await invoke(["hosts", "check", "a", "--json"], env);
  expect(JSON.parse(check.out)).toMatchObject({
    taube: { status: "ready", version: "0.7.9" },
  });
  const invocations = join(dir, "pi5/legacy-invocations");
  const before = await readFile(invocations, "utf8");
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "unix",
    "--prompt",
    "x",
  ];
  expect((await invoke(args, env)).code).toBe(1);
  expect(await readFile(invocations, "utf8")).toBe(before);
});

test("failed timeout is durable and bounded recovery validates the new destination in the caller's home", async () => {
  const { path, env } = await loginFixture();
  const executable = join(path, "taube");
  await symlink(command[1], executable);
  await localConfig({ a: { ssh: "pi5" } });
  const check = (overrides: NodeJS.ProcessEnv = env) =>
    invoke(["hosts", "check", "a", "--json"], overrides);
  expect((await check()).code).toBe(0);
  const scope = join(home, "hosts/a.json");
  const ready = await readFile(scope, "utf8");

  const other = join(dir, "other");
  await mkdir(other);
  await json(join(other, "config.json"), { hosts: { a: { ssh: "pi5" } } });
  const slow = join(dir, "slow-login");
  await writeFile(slow, "#!/bin/sh\nexec /bin/sleep 8\n", { mode: 0o700 });
  const start = Date.now();
  const failed = await check({ ...env, SHELL: slow });
  expect(JSON.parse(failed.out).errorCode).toBe("timeout");
  expect(Date.now() - start).toBeLessThan(7500);
  expect(JSON.parse(await readFile(scope, "utf8"))).toMatchObject({
    invalid: true,
  });

  expect((await check({ ...env, LOSOFT_TAUBE_HOME: other })).code).toBe(0);
  expect(
    JSON.parse(await readFile(join(other, "hosts/a.json"), "utf8")).ssh,
  ).toBe("pi5");
  expect(await readFile(scope, "utf8")).not.toBe(ready);

  await receiver("replacement");
  await localConfig({ a: { ssh: "replacement" } });
  const { out, err, code } = await invoke(
    ["sessions", "list", "--host", "a", "--output", "json"],
    env,
  );
  expect(code, out + err).toBe(0);
  expect(JSON.parse(await readFile(scope, "utf8"))).toMatchObject({
    ssh: "replacement",
    command: [executable],
  });
});

test("incompatible exact managed installation yields to a verified login candidate", async () => {
  const { path, env } = await loginFixture();
  await symlink(command[1], join(path, "taube"));
  const version = (await run(["--version"])).trim();
  const base = join(dir, "pi5/.taube/cli");
  const managed = join(base, version);
  await mkdir(managed, { recursive: true });
  await mkdir(join(base, "99.0.0"));
  await writeFile(
    join(managed, "taube"),
    `#!/bin/sh
case "$1" in
  --version) echo 0.7.9 ;;
  host-info) echo '{"protocolVersion":0,"taubeVersion":"0.7.9"}' ;;
esac
`,
    { mode: 0o700 },
  );
  await writeFile(
    join(base, "99.0.0/taube"),
    '#!/bin/sh\necho invoked >"$HOME/unrelated-version"\n',
    { mode: 0o700 },
  );
  await localConfig({ a: { ssh: "pi5" } });
  const { out, err, code } = await invoke(
    ["hosts", "check", "a", "--json"],
    env,
  );
  expect(code, out + err).toBe(0);
  expect(JSON.parse(out).taube.source).toBe("login-path");
  await expect(stat(join(dir, "pi5/unrelated-version"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("known read-only inspection keeps a cold receiver home empty", async () => {
  const { path, env } = await loginFixture();
  await symlink(command[1], join(path, "taube"));
  await mkdir(join(dir, "cold"));
  await localConfig({ a: { ssh: "cold" } });
  const { out, err, code } = await invoke(
    ["hosts", "check", "a", "--json"],
    env,
  );
  expect(code, out + err).toBe(0);
  expect(await readdir(join(dir, "cold"))).toEqual([]);
  expect((await call("hosts", "--json")).hosts[1].errorCode).toBeNull();
  expect(await readdir(join(dir, "cold"))).toEqual([]);
});

test("environment diagnostics identify missing Node, old Node and an unsupported remote platform", async () => {
  const { path, env } = await loginFixture();
  await symlink(command[1], join(path, "taube"));
  await localConfig({ a: { ssh: "pi5" } });
  const check = () => invoke(["hosts", "check", "a", "--json"], env);
  await unlink(join(path, "node"));
  expect(JSON.parse((await check()).out).errorCode).toBe("node_missing");
  await writeFile(
    join(path, "node"),
    `#!/bin/sh
[ "$1" = --version ] || exit 1
echo v20.0.0
`,
    { mode: 0o700 },
  );
  expect(JSON.parse((await check()).out)).toMatchObject({
    errorCode: "node_too_old",
    node: "v20.0.0",
  });
  await writeFile(join(dir, "uname"), "#!/bin/sh\necho Plan9\n", {
    mode: 0o700,
  });
  expect(JSON.parse((await check()).out)).toMatchObject({
    errorCode: "unsupported_remote_platform",
    platform: "Plan9",
  });
});

test("a missing checked relay launcher invalidates the plan before any receiver command starts", async () => {
  const { path, env } = await loginFixture();
  const executable = join(path, "taube");
  await symlink(command[1], executable);
  await localConfig({ a: { ssh: "pi5" } });
  expect((await invoke(["hosts", "check", "a", "--json"], env)).code).toBe(0);
  await unlink(executable);
  const { out, err, code } = await invoke(
    ["sessions", "list", "--host", "a", "--output", "json"],
    env,
  );
  expect(out).toBe("");
  expect(err).toContain("taube_failed");
  expect(code).toBe(1);
  expect(
    JSON.parse(await readFile(join(home, "hosts/a.json"), "utf8")),
  ).toMatchObject({ invalid: true });
  await symlink(command[1], executable);
  expect(
    (await invoke(["sessions", "list", "--host", "a", "--output", "json"], env))
      .code,
  ).toBe(0);
});
