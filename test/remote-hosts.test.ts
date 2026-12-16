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
import { probeErrorCode } from "../src/ssh.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { fixtureMuxTransport } from "./fixtures/mux-transport.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
const root = resolve(import.meta.dir, "..");
const command = ["node", join(root, "dist/cli.js")];
const adapter = ["node", join(root, "dist/taube-test-acp.js")];
let dir: string, home: string;
const json = (path: string, data: unknown) =>
  writeFile(path, JSON.stringify(data));
async function invoke(
  args: string[],
  overrides: NodeJS.ProcessEnv = {},
  answer?: string,
) {
  const tty =
    answer === undefined
      ? []
      : ["python3", join(root, "test/fixtures/answer-tty.py"), answer];
  const p = Bun.spawn(
    [...tty, command[0], overrides.FAKE_CANDIDATE_CLI ?? command[1], ...args],
    {
      cwd: dir,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        TAUBE_DISPATCHER: "fixture",
        LOSOFT_TAUBE_HOME: home,
        FAKE_ROOT: dir,
        FAKE_MASTER_PID: String(process.pid),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: dir,
        PATH: `${dir}:${process.env.PATH}`,
        ...overrides,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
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
  });
  const open = (await log()).find((args) => args.includes("-f")) ?? [];
  expect(open).not.toContain("BatchMode=yes");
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
    fix: {
      argv: ["taube", "hosts", "check", name, "--install"],
      runOn: "local",
    },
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

async function npmFixture(ssh = "pi5") {
  const { path, env } = await loginFixture();
  const version = (await run(["--version"])).trim();
  const base = join(dir, ssh, ".taube/cli");
  if (ssh !== "pi5") await receiver(ssh);
  await localConfig({ a: { ssh } });
  await symlink(join(root, "test/fixtures/fake-npm.cjs"), join(path, "npm"));
  const npmEnv = {
    ...env,
    FAKE_NPM_SPEC: `@losoft/taube@${version}`,
    FAKE_NPM_BUNDLE: root,
  };
  const check = async (flags: string[], extra: NodeJS.ProcessEnv = {}) => {
    const { out, err, code } = await invoke(
      ["hosts", "check", "a", "--json", ...flags],
      { ...npmEnv, ...extra },
    );
    return { result: JSON.parse(out), err, code };
  };
  return { path, check, npmEnv, version, base };
}

test("host setup requires consent and persists the actual versioned npm launcher", async () => {
  const { check, base, version, npmEnv } = await npmFixture();
  for (const flags of [[], ["--no-install"]]) {
    expect(await check(flags)).toMatchObject({
      code: 1,
      result: {
        errorCode: "taube_missing",
        fix: {
          argv: ["taube", "hosts", "check", "a", "--install"],
          runOn: "local",
        },
        setup: { method: null, status: "skipped", errorCode: null },
      },
    });
  }
  await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
  await localConfig({ a: { ssh: "pi5", command: ["taube"] } });
  expect(await check(["--install"])).toMatchObject({
    code: 1,
    result: {
      errorCode: "remote_command_failed",
      fix: null,
      setup: { status: "skipped" },
    },
  });
  await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await localConfig({ a: { ssh: "pi5" } });
  const result = await check(["--install"]);
  const launcher = join(base, version, "node_modules/.bin/taube");
  expect(result).toMatchObject({
    code: 0,
    result: {
      errorCode: null,
      taube: { command: [launcher], source: "versioned", version },
      setup: { method: "npm", status: "installed", errorCode: null },
    },
  });
  const call = JSON.parse(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim(),
  );
  expect(call).toEqual([
    "install",
    "--prefix",
    expect.stringContaining(join(base, `.staging-${version}-`)),
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    npmEnv.FAKE_NPM_SPEC,
  ]);
  const planPath = join(home, "hosts/a.json");
  expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
    command: [launcher],
    source: "versioned",
    loginPath: npmEnv.CHECK_LOGIN_PATH,
  });
  expect((await stat(planPath)).mode & 0o777).toBe(0o600);
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "skipped" } },
  });
  expect(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
  ).toHaveLength(1);
  expect((await readdir(join(dir, "pi5"))).sort()).toEqual([
    ".taube",
    "auth",
    "config.json",
  ]);
  expect((await invoke(["sessions", "list", "--host", "a"], npmEnv)).code).toBe(
    0,
  );
});

test("host setup maps offline npm, unavailable versions and failed proof and can retry", async () => {
  const { check, base, version } = await npmFixture();
  for (const [mode, errorCode] of [
    ["offline", "install_failed"],
    ["unavailable", "version_unavailable"],
    ["unverified", "install_failed"],
  ]) {
    expect(await check(["--install"], { FAKE_NPM_MODE: mode })).toMatchObject({
      code: 1,
      result: { setup: { method: "npm", status: "failed", errorCode } },
    });
    expect(await readdir(base)).toEqual([`.setup-${version}`]);
  }
  await expect(stat(join(dir, "pi5/unverified-ran"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
});

test("host setup checks Node and npm and validates both flag conflicts before SSH", async () => {
  const { check, path, npmEnv, base } = await npmFixture();
  const before = await stat(join(dir, "calls")).catch(() => undefined);
  for (const args of [
    ["check", "a", "--install", "--no-install"],
    ["connect", "a", "--install", "--no-check"],
  ]) {
    const { err: error, code } = await invoke(["hosts", ...args], npmEnv);
    expect(code).toBe(1);
    expect(error).toContain("invalid_arguments");
  }
  expect(await stat(join(dir, "calls")).catch(() => undefined)).toEqual(before);
  await unlink(join(path, "node"));
  await writeFile(
    join(path, "node"),
    '#!/bin/sh\nprintf "v18.0.0\n"\n[ "$1" = --version ]\n',
    { mode: 0o700 },
  );
  expect(await check(["--install"])).toMatchObject({
    code: 1,
    result: { setup: { status: "failed", errorCode: "node_too_old" } },
  });
  await unlink(join(path, "node"));
  await symlink(Bun.which("node") ?? process.execPath, join(path, "node"));
  await unlink(join(path, "npm"));
  expect(await check(["--install"])).toMatchObject({
    code: 1,
    result: { setup: { status: "failed", errorCode: "npm_missing" } },
  });
  await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("host setup serializes two callers with distinct local launch plans", async () => {
  const { check, version, base } = await npmFixture();
  const other = join(dir, "other");
  await mkdir(other);
  await cp(join(home, "config.json"), join(other, "config.json"));
  const results = await Promise.all([
    check(["--install"], { FAKE_NPM_MODE: "concurrent" }),
    check(["--install"], {
      FAKE_NPM_MODE: "concurrent",
      LOSOFT_TAUBE_HOME: other,
    }),
  ]);
  expect(results.map((x) => x.code)).toEqual([0, 0]);
  expect(results.map((x) => x.result.setup.status).sort()).toEqual([
    "already_installed",
    "installed",
  ]);
  expect(await readdir(base)).toEqual([`.setup-${version}`, version]);
  expect(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
  ).toHaveLength(1);
  for (const local of [home, other]) {
    expect(
      JSON.parse(await readFile(join(local, "hosts/a.json"), "utf8")).source,
    ).toBe("versioned");
  }
});

test("host setup retries a staging collision without reusing the collided directory", async () => {
  const { check, base } = await npmFixture();
  expect(
    await check(["--install"], { FAKE_SETUP_COLLISION: "yes" }),
  ).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  const collided = await readFile(join(dir, "pi5/collision-once"), "utf8");
  expect(await readdir(join(base, collided))).toEqual([]);
  const executed = JSON.parse(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim(),
  );
  expect(executed[2]).not.toBe(join(base, collided));
});

test("host setup reclaims only identified inactive staging under the destination lock", async () => {
  const { check, base, version } = await npmFixture();
  const lock = join(base, `.setup-${version}`);
  await mkdir(lock, { recursive: true, mode: 0o700 });
  const marker = async (group: number | null) => {
    const name = `.staging-${version}-${crypto.randomUUID()}`;
    const folder = join(base, name);
    await mkdir(folder, { mode: 0o700 });
    const details = await stat(folder, { bigint: true });
    const stage = [details.dev, details.ino, details.birthtimeNs].join(":");
    await json(join(lock, name), { schema: 1, stage, group });
    return { name, folder };
  };
  const owner = Bun.spawn(
    [
      "python3",
      "-c",
      "import os,sys; os.setsid(); print(os.getpid(), flush=True); sys.stdin.read()",
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  const reader = owner.stdout.getReader();
  const group = Number(new TextDecoder().decode((await reader.read()).value));
  expect(group).toBeGreaterThan(1);
  const active = await marker(group);
  const abandoned = await marker(2147483647);
  const unrelated = join(base, `.staging-${version}-${crypto.randomUUID()}`);
  await mkdir(unrelated, { mode: 0o700 });
  try {
    expect(await check(["--install"])).toMatchObject({
      code: 1,
      result: { setup: { status: "failed" } },
    });
    await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readdir(active.folder)).toEqual([]);
  } finally {
    owner.stdin.end();
    await owner.exited;
  }
  await unlink(join(lock, active.name));
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  await expect(stat(abandoned.folder)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readdir(active.folder)).toEqual([]);
  expect(await readdir(unrelated)).toEqual([]);
});

test("host setup handles destination permissions without npm", async () => {
  const { check, base, version } = await npmFixture();
  await mkdir(base, { recursive: true });
  const blocker = join(base, `.setup-${version}`);
  const rootUser = process.getuid?.() === 0;
  if (rootUser) await writeFile(blocker, "unrelated");
  else await chmod(base, 0o500);
  try {
    expect(await check(["--install"])).toMatchObject({
      code: 1,
      result: { setup: { status: "failed", errorCode: "install_failed" } },
    });
    await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    if (rootUser) await unlink(blocker);
    else await chmod(base, 0o700);
  }
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
});

test("host setup leaves an older running process able to load its original split module", async () => {
  const { check, base } = await npmFixture();
  const old = join(base, "0.0.1");
  await mkdir(old, { recursive: true });
  const chunk = join(old, "chunk.mjs");
  await writeFile(chunk, 'export default "older session chunk";');
  const session = Bun.spawn(
    [
      command[0],
      "--input-type=module",
      "-e",
      'console.log("ready"); for await (const _ of process.stdin) break; console.log((await import(process.argv[1])).default);',
      chunk,
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  const reader = session.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      "ready\n",
    );
    expect(await check(["--install"])).toMatchObject({
      code: 0,
      result: { setup: { status: "installed" } },
    });
    session.stdin.write("continue\n");
    session.stdin.end();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      "older session chunk\n",
    );
    expect(await session.exited).toBe(0);
  } finally {
    session.stdin.end();
    await session.exited;
  }
});

test("host setup never automatically replays uncertain delivery", async () => {
  const { check } = await npmFixture();
  for (const boundary of ["before", "after"]) {
    expect(
      await check(["--install"], { FAKE_SETUP_TRANSPORT: boundary }),
    ).toMatchObject({
      code: 1,
      result: { setup: { status: "failed", errorCode: "unreachable" } },
    });
    if (boundary === "before")
      await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
        code: "ENOENT",
      });
  }
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "skipped" } },
  });
  expect(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
  ).toHaveLength(1);
});

test("host setup shows the exact npm command on the terminal and defaults to no", async () => {
  const ssh = "pi5 night shift";
  const { npmEnv, base, version } = await npmFixture(ssh);
  const args = ["hosts", "check", "a", "--json"];
  const {
    out: refused,
    err: prompt,
    code: refusedCode,
  } = await invoke(args, npmEnv, "");
  expect(refusedCode).toBe(1);
  expect(JSON.parse(refused).setup.status).toBe("skipped");
  expect(prompt).toContain(
    `Install Taube ${version} on "${ssh}" in '${join(base, version)}'?`,
  );
  await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
  const { err: suppressed, code: suppressedCode } = await invoke(
    [...args, "--no-install"],
    npmEnv,
    "yes",
  );
  expect(suppressedCode).toBe(1);
  expect(suppressed).toBe("");
  const {
    out: accepted,
    err: confirmed,
    code: acceptedCode,
  } = await invoke(args, npmEnv, "yes");
  expect(acceptedCode, confirmed).toBe(0);
  expect(JSON.parse(accepted).setup.status).toBe("installed");
  const argv = JSON.parse(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim(),
  ) as string[];
  const shown = confirmed
    .split("\n")
    .find((line) => line.startsWith("npm install "));
  expect(shown).toBeDefined();
  const displayed = Bun.spawnSync(["/bin/sh", "-c", `printf '%s\\0' ${shown}`]);
  expect(displayed.stdout.toString().split("\0")).toEqual(["npm", ...argv, ""]);
});

test("host setup requires new interactive consent after a staging collision", async () => {
  const { npmEnv } = await npmFixture();
  const args = ["hosts", "check", "a", "--json"];
  const {
    out: collision,
    err: prompt,
    code,
  } = await invoke(args, { ...npmEnv, FAKE_SETUP_COLLISION: "yes" }, "y");
  expect(code).toBe(1);
  expect(JSON.parse(collision).setup).toMatchObject({
    status: "failed",
    errorCode: "install_failed",
  });
  const collided = await readFile(join(dir, "pi5/collision-once"), "utf8");
  expect(prompt).toContain(collided);
  expect(prompt.match(/Install\? /g)).toHaveLength(1);
  await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const {
    out: retried,
    err: nextPrompt,
    code: nextCode,
  } = await invoke(args, npmEnv, "y");
  expect(nextCode, nextPrompt).toBe(0);
  expect(JSON.parse(retried).setup.status).toBe("installed");
  expect(nextPrompt).not.toContain(collided);
});

test("host setup reports failed published-location verification and invalidates the plan", async () => {
  const { check, base, version } = await npmFixture();
  const result = await check(["--install"], { FAKE_BREAK_PUBLISHED: "1" });
  expect(result).toMatchObject({
    code: 1,
    result: {
      errorCode: "taube_failed",
      fix: null,
      taube: { status: "failed", command: null, source: null },
      setup: { status: "failed", errorCode: "install_failed" },
    },
  });
  expect(
    JSON.parse(await readFile(join(home, "hosts/a.json"), "utf8")),
  ).toMatchObject({
    invalid: true,
  });
  expect((await readdir(base)).sort()).toEqual([`.setup-${version}`, version]);
});

const inspectionFixture = join(root, "test/fixtures/setup-inspection.cjs");
const inspectionOptions = `--require=${inspectionFixture}`;
async function inspectionEvents() {
  const lines = (await readFile(join(dir, "inspection"), "utf8"))
    .trim()
    .split("\n");
  return lines.map(
    (line) =>
      JSON.parse(line) as { kind: string; entry: string; operation: string },
  );
}

test("host setup verifies staged and published launchers without package, adapter or filesystem side effects", async () => {
  const { check, path, base, version } = await npmFixture();
  const fakeAdapter = join(path, "fixture-adapter");
  await writeFile(fakeAdapter, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const control = Bun.spawnSync(
    [
      command[0],
      "-e",
      'require("node:fs").writeFileSync(process.argv[1], "control");' +
        'delete process.env.FAKE_VERIFY_CONTROL;const {spawnSync}=require("node:child_process");spawnSync("npm", []);spawnSync(process.argv[2], []);',
      join(dir, "control-write"),
      fakeAdapter,
    ],
    {
      env: {
        ...process.env,
        PATH: path,
        FAKE_ROOT: dir,
        NODE_OPTIONS: inspectionOptions,
        FAKE_VERIFY_CONTROL: "1",
      },
    },
  );
  expect(control.exitCode, control.stderr.toString()).toBe(0);
  expect((await inspectionEvents()).map((event) => event.kind)).toEqual([
    "entry",
    "filesystem",
    "package",
    "adapter",
  ]);
  await unlink(join(dir, "inspection"));
  await unlink(join(dir, "npm-calls"));
  await receiver("pi5", { agents: { fixture: { argv: [fakeAdapter] } } });
  expect(
    await check(["--install"], { NODE_OPTIONS: inspectionOptions }),
  ).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  const events = await inspectionEvents();
  for (const operation of ["--version", "_inspect-host-v1"]) {
    expect(events).toContainEqual({
      kind: "entry",
      entry: join(base, version, "node_modules/.bin/taube"),
      operation,
    });
    expect(events).toContainEqual({
      kind: "entry",
      entry: expect.stringContaining("/.staging-"),
      operation,
    });
  }
  expect(events.every((event) => event.kind === "entry")).toBe(true);
  expect(await readdir(join(dir, "pi5/auth"))).toEqual([]);
});

test("host setup recovers a dead worker's lock and unpublished package on explicit retry", async () => {
  const { check, base, version } = await npmFixture();
  const interrupted = await check(["--install"], {
    NODE_OPTIONS: inspectionOptions,
    FAKE_SETUP_ABORT: "1",
  });
  expect(interrupted).toMatchObject({
    code: 1,
    result: { setup: { status: "failed" } },
  });
  const abandoned = (await readdir(base)).find((name) =>
    name.startsWith(".staging-"),
  );
  expect(abandoned).toBeDefined();
  await expect(stat(join(base, version))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  expect((await readdir(base)).sort()).toEqual([`.setup-${version}`, version]);
  const stages = (await readFile(join(dir, "npm-calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)[2]);
  expect(stages).toHaveLength(2);
  expect(stages[0]).not.toBe(stages[1]);
});

async function qualificationFixture(outdir: string) {
  const shim = join(dir, "python3");
  const source = await readFile(
    join(root, "test/fixtures/fake-setup-mux.py"),
    "utf8",
  );
  await writeFile(shim, `#!${Bun.which("python3")}\n${source}`, {
    mode: 0o700,
  });
  const built = await Bun.build({
    entrypoints: [join(root, "src/cli.ts")],
    outdir,
    target: "node",
    packages: "external",
    plugins: [fixtureMuxTransport(shim)],
    define: { TAUBE_MUX_QUALIFICATION: "true" },
  });
  expect(built.success).toBe(true);
  return {
    FAKE_CANDIDATE_CLI: join(outdir, "cli.js"),
    FAKE_NPM_DIST: outdir,
    TAUBE_OBSERVED: "observed",
  };
}

test.skipIf(process.platform !== "linux")(
  "host setup opens a separate qualified operation and rejects a probe frame",
  async () => {
    const { npmEnv, base, version } = await npmFixture();
    await localConfig({ a: { ssh: "ssh://pi5" } });
    const outdir = await mkdtemp(join(root, "dist", "setup-mux-"));
    const args = ["hosts", "check", "a", "--connected-only", "--json"];
    const calls = join(dir, "mux-calls");
    try {
      const env = { ...npmEnv, ...(await qualificationFixture(outdir)) };
      const { out: regular, code: unsupported } = await invoke(
        [...args, "--master-generation", "observed", "--install"],
        npmEnv,
      );
      expect(unsupported).toBe(1);
      expect(JSON.parse(regular)).toMatchObject({
        errorCode: "admission_unsupported",
        setup: { status: "skipped" },
      });
      const { out: obsolete, code: obsoleteCode } = await invoke(
        [...args, "--master-generation", "obsolete", "--install"],
        env,
      );
      expect(obsoleteCode).toBe(1);
      expect(JSON.parse(obsolete)).toMatchObject({
        errorCode: "connection_lost",
        setup: { status: "skipped" },
      });
      await expect(stat(calls)).rejects.toMatchObject({ code: "ENOENT" });
      const approved = [...args, "--master-generation", "observed"];
      const { out: missing, code: missingCode } = await invoke(
        [...approved, "--no-install"],
        env,
      );
      expect(missingCode).toBe(1);
      expect(JSON.parse(missing)).toMatchObject({
        errorCode: "taube_missing",
        setup: { status: "skipped" },
      });
      const { out: badFrame, code: badFrameCode } = await invoke(
        [...approved, "--install"],
        { ...env, FAKE_SETUP_FRAME: "probe" },
      );
      expect(badFrameCode).toBe(1);
      expect(JSON.parse(badFrame)).toMatchObject({
        setup: { status: "failed" },
      });
      await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
      const {
        out: installed,
        err,
        code,
      } = await invoke([...approved, "--install"], env);
      expect(code, err + installed).toBe(0);
      expect(JSON.parse(installed)).toMatchObject({
        connection: "open",
        masterGeneration: "observed",
        setup: { status: "installed" },
        taube: {
          source: "versioned",
          command: [join(base, version, "node_modules/.bin/taube")],
        },
      });
      const {
        out: reused,
        err: reuseError,
        code: reuseCode,
      } = await invoke(["hosts", "connect", "a", "--install", "--json"], env);
      expect(reuseCode, reuseError).toBe(0);
      expect(JSON.parse(reused)).toMatchObject({
        status: "already_connected",
        check: {
          masterGeneration: "observed",
          setup: { status: "skipped" },
        },
      });
      const operations = (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(operations).toEqual([
        ["taube-probe", ""],
        ["taube-probe", ""],
        ["taube-setup-v1", expect.stringMatching(/^taube-setup-v1:/)],
        ["taube-probe", ""],
        ["taube-setup-v1", expect.stringMatching(/^taube-setup-v1:/)],
        ["taube-probe", ""],
        ["taube-probe", ""],
      ]);
      expect(operations[2][1]).not.toBe(operations[4][1]);
      expect(
        (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
      ).toHaveLength(1);
    } finally {
      await rm(outdir, { recursive: true, force: true });
    }
  },
);

test("host setup rejects standalone and conflicting admission flags before SSH", async () => {
  for (const flags of [
    ["--connected-only"],
    ["--master-generation", "test"],
    ["--connected-only=false"],
    ["--connected-only", "--master-generation", "test", "--no-install"],
  ]) {
    const { err: error, code } = await invoke([
      "hosts",
      "check",
      "a",
      "--install",
      ...flags,
    ]);
    expect(code).toBe(1);
    expect(error).toMatch(/invalid_arguments|does not take an argument/);
  }
  await expect(stat(join(dir, "calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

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
  expect(
    await call("hosts", "connect", "a", "--no-check", "--no-install", "--json"),
  ).toMatchObject({ check: null });
  const explicit = await invoke([
    "hosts",
    "connect",
    "a",
    "--install",
    "--json",
  ]);
  expect(explicit.code).toBe(1);
  expect(JSON.parse(explicit.out)).toMatchObject({
    status: "already_connected",
    check: {
      connection: "open",
      errorCode: "admission_unsupported",
      setup: { status: "skipped" },
    },
  });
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
