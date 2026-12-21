import { beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adapter,
  host,
  json,
  remoteHostCli,
} from "../fixtures/remote-host-cli.ts";

import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const cli = remoteHostCli();
const profile = {
  argv: [
    "node",
    "-e",
    'console.log(process.env.SETUP_OK,process.env.SECRET,process.cwd());console.log("x".repeat(1100000))',
  ],
  env: { SETUP_OK: "yes" },
};
const setupProfiles = {
  install: profile,
  fail: { argv: ["node", "-e", "process.exit(3)"] },
  slow: { argv: ["node", "-e", "setTimeout(()=>{},60000)"], timeoutMs: 100 },
  missing: { argv: ["taube-setup-missing-program"] },
};
beforeEach(async () => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: cli.paths.dir });
  git("init", "-q");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-qm",
    "init",
    "--allow-empty",
  );
  await cli.localConfig(
    {},
    { agents: { fixture: { argv: adapter } }, setupProfiles },
  );
});
const flags = ["fixture", "--worktree", "--prompt", "test", "--output", "json"];
test("setup output stays private and only the profile environment reaches the tool", async () => {
  const result = JSON.parse(
    await cli.run(["dispatch", "--setup", "install", ...flags], true, {
      SECRET: "hidden",
    }),
  );
  expect(result.setup).toMatchObject({ status: "completed", exitCode: 0 });
  const path = join(cli.paths.home, "setup-logs", `${result.sessionId}.log`);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const log = await readFile(path, "utf8");
  expect(log).toContain(`yes undefined ${result.worktree.path}`);
  expect(log.length).toBe(1048576);
});
test.each([
  ["absent", "setup_profile_unknown"],
  ["missing", "setup_tool_missing"],
  ["fail", "setup_failed"],
  ["slow", "setup_timeout"],
])("profile %s reports %s", async (name, code) => {
  const r = await cli.invoke(["dispatch", ...flags, "--setup", name]);
  expect(r.code, r.err + r.out).not.toBe(0);
  expect(r.out).toContain(code);
  const data = JSON.parse(r.out);
  if (name === "fail")
    expect(data.setup).toMatchObject({
      status: "failed",
      exitCode: 3,
      errorCode: code,
    });
  if (name === "slow") expect(data.setup.errorCode).toBe(code);
});
test("named host resolves the receiver profile once and retains setup on wait", async () => {
  await cli.localConfig(
    { a: host("pi5") },
    { setupProfiles: { install: setupProfiles.fail } },
  );
  await cli.receiver("pi5", { setupProfiles });
  const receipt = await cli.call(
    "dispatch",
    "--setup",
    "install",
    "fixture",
    "--host",
    "a",
    "--worktree",
    "--cwd",
    cli.paths.dir,
    "--detach",
    "--prompt",
    "test",
  );
  expect(receipt.setup.status).toBe("pending");
  const wait = await cli.call(
    "sessions",
    "wait",
    receipt.sessionId,
    "--host",
    "a",
  );
  expect(JSON.stringify(wait)).toContain('"profile":"install"');
});
test("a stopped setup releases its slot before the next setup starts", async () => {
  const marker = join(cli.paths.dir, "started");
  const wait = {
    argv: [
      "node",
      "-e",
      'require("node:fs").writeFileSync(process.env.MARKER,"started");setTimeout(()=>{},60000)',
    ],
    env: { MARKER: marker },
  };
  await cli.localConfig(
    {},
    {
      maxSessions: 1,
      agents: { fixture: { argv: adapter } },
      setupProfiles: { ...setupProfiles, wait },
    },
  );
  const start = (name: string) =>
    cli.call("dispatch", ...flags, "--detach", "--setup", name);
  const first = await start("wait");
  for (let i = 0; i < 100 && !(await Bun.file(marker).exists()); i++)
    await Bun.sleep(50);
  expect(await Bun.file(marker).exists()).toBe(true);
  const second = await start("install");
  const { sessions } = await cli.call("sessions", "list");
  expect(
    sessions.find((s: { id: string }) => s.id === second.sessionId).setup
      .status,
  ).toBe("pending");
  await cli.call("sessions", "stop", first.sessionId);
  const stopped = await cli.invoke(["sessions", "wait", first.sessionId]);
  expect(JSON.parse(stopped.out).sessions[0].setup.status).toBe("interrupted");
  expect(
    (await cli.call("sessions", "wait", second.sessionId)).sessions[0].setup
      .status,
  ).toBe("completed");
});
test("an approved tool wins over a program on the checkout PATH, and a follow-up skips setup", async () => {
  const marker = join(cli.paths.dir, "install-count");
  const scenario = join(cli.paths.dir, "resume.json");
  await json(scenario, {
    sessionEntryPoint: "load",
    modernDiscovery: true,
    steps: [{ prompt: "test", text: "ok" }],
  });
  await cli.localConfig(
    {},
    { agents: { fixture: { argv: [...adapter, "--scenario", scenario] } } },
  );
  const shadow = join(cli.paths.dir, "install-shadow");
  await Bun.write(shadow, "#!/bin/sh\nexit 3\n");
  await chmod(shadow, 0o700);
  const trusted = await mkdtemp(join(tmpdir(), "taube-trusted-"));
  try {
    const tool = join(trusted, "install-shadow");
    await Bun.write(tool, '#!/bin/sh\nprintf 1 >> "$MARKER"\n');
    await chmod(tool, 0o700);
    const argv = ["install-shadow"];
    const env = { PATH: [cli.paths.dir, trusted, process.env.PATH].join(":") };
    await cli.run(
      [
        "config",
        "set",
        "setupProfiles.once",
        JSON.stringify({ argv, env: { MARKER: marker } }),
      ],
      true,
      env,
    );
    const first = JSON.parse(
      await cli.run(["dispatch", ...flags, "--setup", "once"], true, env),
    );
    expect(first.setup.status).toBe("completed");
    const second = JSON.parse(
      await cli.run(
        [
          "sessions",
          "resume",
          first.sessionId,
          "--prompt",
          "test",
          "--output",
          "json",
        ],
        true,
        env,
      ),
    );
    expect(second.setup).toEqual(first.setup);
    expect(await Bun.file(marker).text()).toBe("1");
  } finally {
    await rm(trusted, { recursive: true, force: true });
  }
});
