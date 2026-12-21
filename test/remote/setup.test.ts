import { beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { adapter, host, remoteHostCli } from "../fixtures/remote-host-cli.ts";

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
}, 15000);
