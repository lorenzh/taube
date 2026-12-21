import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { remoteHostCli } from "../fixtures/remote-host-cli.ts";

const cli = remoteHostCli();
test("transfer, fetch and replay an unchanged commit", async () => {
  const cwd = cli.paths.dir;
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "init",
      "--allow-empty",
    ],
    { cwd },
  );
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--repo-local",
    ".",
    "--request-id",
    "smoke",
    "--prompt",
    "test",
    "--output",
    "json",
  ];
  const first = await cli.call(...args);
  expect(first.worktree.delivery.status).toBe("ready");
  const result = await cli.call(
    "sessions",
    "fetch",
    first.sessionId,
    "--host",
    "a",
    "--json",
  );
  expect(result.oid).toBe(first.worktree.base);
  expect((await cli.call(...args)).sessionId).toBe(first.sessionId);
}, 30000);
