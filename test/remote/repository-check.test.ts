import { expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { host, remoteHostCli } from "../fixtures/remote-host-cli.ts";

import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, invoke, call, localConfig } = remoteHostCli();
function fixture() {
  const repo = join(paths.dir, "source");
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: paths.dir,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  }
  git("init", "-b", "main", repo);
  git(
    "-C",
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=user@example.invalid",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-m",
    "base",
  );
  const branches = () => git("-C", repo, "branch", "--format=%(refname:short)");
  return { repo, branches };
}
const check = (url: string, ref = "main") => [
  "repositories",
  "check",
  url,
  "--ref",
  ref,
  "--host",
  "a",
  "--json",
];
const dispatch = (url: string) => [
  "dispatch",
  "fixture",
  "--host",
  "a",
  "--repo",
  url,
  "--ref",
  "main",
  "--prompt",
  "test",
  "--output",
  "json",
];
test("repository check fetches and checks push without a branch, session or committer", async () => {
  const { repo, branches } = fixture();
  expect(await call(...check(repo))).toMatchObject({
    host: "a",
    pushCheck: "dry_run_passed",
    identity: "missing",
    fetch: "ok",
    errorCode: null,
  });
  expect(branches()).toBe("main");
  expect((await call("sessions", "list", "--host", "a")).sessions).toHaveLength(
    0,
  );
  const result = await call(...dispatch(repo));
  expect(result.pushCheck).toBe("dry_run_passed");
  expect(result.worktree.delivery.status).toBe("pushed");
});
test("upload-only Git transport stops dispatch before a prompt or upstream branch", async () => {
  const { repo, branches } = fixture();
  const ssh = join(paths.dir, "upload-only");
  await writeFile(
    ssh,
    `#!/bin/sh
case "$2" in
git-upload-pack*) exec git-upload-pack "${repo}" ;;
*) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const env = { GIT_SSH: ssh, GIT_SSH_VARIANT: "simple" };
  const url = "fixture:/repo";
  const response = await invoke(check(url), env);
  expect(response.code).toBe(1);
  expect(JSON.parse(response.out)).toMatchObject({
    fetch: "ok",
    pushCheck: "failed",
    errorCode: "repo_push_preflight_failed",
  });
  const run = await invoke(dispatch(url), env);
  expect(run.code).toBe(1);
  expect(JSON.parse(run.out)).toMatchObject({
    sessionId: null,
    promptDelivered: false,
    failure: { code: "repo_push_preflight_failed" },
  });
  expect((await call("sessions", "list", "--host", "a")).sessions).toHaveLength(
    0,
  );
  expect(branches()).toBe("main");
});
test("missing and unclear fetch errors stay separate", async () => {
  const { repo } = fixture();
  for (const [args, code] of [
    [check(repo, "absent"), "repo_ref_not_found"],
    [check(join(paths.dir, "missing")), "repo_fetch_failed"],
  ] as const) {
    const result = await invoke(args);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({
      fetch: "failed",
      errorCode: code,
    });
  }
});
test("a missing receiver Git binary is diagnosed", async () => {
  const { repo } = fixture();
  const bin = join(paths.dir, "launcher-missing-git");
  await mkdir(bin);
  const node = Bun.which("node");
  if (!node) throw new Error("Missing test runtime");
  await symlink(node, join(bin, "node"));
  await localConfig({ a: host("launcher-missing-git") });
  const result = await invoke(check(repo));
  expect(result.out + result.err).toContain("git_missing");
});
test("classic receivers keep dispatch compatibility and decline explicit checks", async () => {
  await localConfig({ a: host("partial-legacy") });
  const args = dispatch("fixture:/repo");
  args[1] = "codex";
  expect(await call(...args)).toMatchObject({
    sessionId: "fixture-session",
    pushCheck: "unsupported",
  });
  const legacy = await invoke(check("fixture:/repo"));
  expect(JSON.parse(legacy.out).errorCode).toBe("host_too_old");
});

test("unambiguous repository authentication errors are kept separate from caller SSH errors", async () => {
  const ssh = join(paths.dir, "auth-denied");
  await writeFile(
    ssh,
    '#!/bin/sh\necho "Permission denied (publickey)." >&2\nexit 1\n',
    { mode: 0o755 },
  );
  const result = await invoke(check("fixture:/repo"), {
    GIT_SSH: ssh,
    GIT_SSH_VARIANT: "simple",
  });
  expect(JSON.parse(result.out)).toMatchObject({
    errorCode: "repo_auth_failed",
    fetch: "failed",
  });
});
test("detached receipts and waits include the same successful preflight", async () => {
  const { repo } = fixture();
  const result = await call(...dispatch(repo), "--detach");
  expect(result).toMatchObject({
    pushCheck: "dry_run_passed",
    worktree: { delivery: { status: "pending" } },
  });
  const { sessions } = await call(
    "sessions",
    "wait",
    result.sessionId,
    "--host",
    "a",
  );
  expect(sessions[0].worktree).toMatchObject({
    pushCheck: "dry_run_passed",
    delivery: { status: "pushed", ref: result.worktree.delivery.ref },
  });
});
