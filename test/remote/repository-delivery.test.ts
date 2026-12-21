import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { adapter, json, remoteHostCli } from "../fixtures/remote-host-cli.ts";

import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, invoke, call, receiver } = remoteHostCli();
function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  return proc.stdout.toString().trim();
}
async function fixture(action: string, fail = false) {
  const scenario = join(paths.dir, "scenario.json");
  const reply = fail
    ? { error: { code: -32603, message: "fixture failure" } }
    : { text: "ok" };
  await json(scenario, {
    sessionEntryPoint: "load",
    modernDiscovery: true,
    steps: [{ prompt: "run", git: action, ...reply }],
  });
  await receiver("pi5", {
    agents: { fixture: { argv: [...adapter, "--scenario", scenario] } },
  });
  const repo = join(paths.dir, "origin.git");
  git(paths.dir, "init", "-b", "main", "src");
  const src = join(paths.dir, "src");
  git(src, "commit", "--allow-empty", "-m", "base");
  git(paths.dir, "clone", "--bare", "src", repo);
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--repo",
    repo,
    "--ref",
    "main",
    "--prompt",
    "run",
    "--output",
    "json",
  ];
  return { repo, args, src, scenario };
}

test("resumed pushes preserve distinct results and an older retry accepts a descendant", async () => {
  const { repo, args } = await fixture("commit");
  const first = await call(...args);
  const second = await call(
    "sessions",
    "resume",
    first.sessionId,
    "--host",
    "a",
    "--prompt",
    "run",
    "--output",
    "json",
  );
  expect(second.worktree.repository).toEqual(first.worktree.repository);
  expect(second.worktree.delivery.oid).not.toBe(first.worktree.delivery.oid);
  expect(git(repo, "rev-parse", first.worktree.branch)).toBe(
    second.worktree.delivery.oid,
  );
  for (const run of [first, second]) {
    expect(
      git(
        run.worktree.path,
        "rev-parse",
        `refs/taube/results/${run.sessionId}`,
      ),
    ).toBe(run.worktree.delivery.oid);
    expect(run.worktree.delivery.status).toBe("pushed");
  }
  expect(
    (await call("sessions", "push", first.sessionId, "--host", "a")).delivery
      .status,
  ).toBe("pushed");
});

test("hook rejection leaves the result retryable without an agent, divergence is never overwritten", async () => {
  const { args, repo, src, scenario } = await fixture("commit");
  const hook = join(repo, "hooks/pre-receive");
  await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const run = await invoke(args);
  expect(run.code).toBe(1);
  const { sessionId, status, worktree } = JSON.parse(run.out);
  expect(status).toBe("completed");
  expect(worktree.pushCheck).toBe("dry_run_passed");
  expect(worktree.delivery.errorCode).toBe("repo_push_rejected");
  expect(git(worktree.path, "rev-parse", worktree.delivery.ref)).toBe(
    worktree.delivery.oid,
  );
  await rm(hook);
  await rm(scenario);
  const push = ["sessions", "push", sessionId, "--host", "a"];
  const ref = `refs/heads/${worktree.branch}`;
  git(src, "commit", "--allow-empty", "-m", "different");
  git(src, "push", repo, `HEAD:${ref}`);
  const retry = await invoke(push);
  expect(retry.out + retry.err).toContain("repo_push_conflict");
  expect(git(repo, "rev-parse", ref)).toBe(git(src, "rev-parse", "HEAD"));
  git(repo, "update-ref", "-d", ref);
  expect((await call(...push)).delivery.status).toBe("pushed");
  const { sessions } = await call("sessions", "wait", sessionId, "--host", "a");
  expect(sessions[0]).toMatchObject({
    status: "completed",
    worktree: { delivery: { status: "pushed" } },
  });
});
test("detached HEAD is pinned without claiming the branch was pushed", async () => {
  const { args } = await fixture("detach");
  const { out } = await invoke(args);
  const { worktree } = JSON.parse(out);
  expect(worktree.delivery.errorCode).toBe("repo_result_head_changed");
  expect(worktree.delivery.headOid).not.toBe(
    git(worktree.path, "rev-parse", worktree.branch),
  );
});
test("uncommitted files stay on the receiver", async () => {
  const { args } = await fixture("dirty");
  const { out, err } = await invoke(args);
  expect(JSON.parse(out).worktree.delivery.uncommitted).toBe(1);
  expect(err).toContain("sessions resume");
});
test("failed adapter results can be delivered explicitly without changing the outcome", async () => {
  const { args } = await fixture("commit", true);
  const { out } = await invoke(args);
  const { sessionId, worktree } = JSON.parse(out);
  expect(worktree.delivery).toMatchObject({ partial: true, status: "ready" });
  expect(
    await call("sessions", "push", sessionId, "--host", "a"),
  ).toMatchObject({
    status: "failed",
    delivery: { partial: true, status: "pushed" },
  });
});

test("a session stop cancels a blocked Git push without changing the adapter result", async () => {
  const { args, repo } = await fixture("commit");
  const ssh = join(paths.dir, "git-transport");
  const dry = join(paths.dir, "dry");
  const pushing = join(paths.dir, "pushing");
  await writeFile(
    ssh,
    `#!/bin/sh
case "$2" in
git-upload-pack*) exec git-upload-pack "${repo}" ;;
git-receive-pack*)
 if [ -e "${dry}" ]; then
   touch "${pushing}"
   exec sleep 45
 fi
 touch "${dry}"
 exec git-receive-pack "${repo}" ;;
*) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  args[args.indexOf(repo)] = "fixture:/repo";
  const dispatch = await invoke([...args, "--detach"], {
    GIT_SSH: ssh,
    GIT_SSH_VARIANT: "simple",
  });
  expect(dispatch.code, dispatch.err).toBe(0);
  const { sessionId } = JSON.parse(dispatch.out);
  const until = Date.now() + 10000;
  while (!(await Bun.file(pushing).exists()) && Date.now() < until)
    await Bun.sleep(50);
  expect(await Bun.file(pushing).exists()).toBe(true);
  const stop = await invoke(["sessions", "stop", sessionId, "--host", "a"]);
  expect(stop.code, stop.err).toBe(0);
  const { sessions } = await call(
    "sessions",
    "wait",
    sessionId,
    "--host",
    "a",
    "--timeout-ms",
    "5000",
  );
  expect(sessions[0]).toMatchObject({
    status: "completed",
    worktree: { delivery: { status: "failed", errorCode: "repo_push_failed" } },
  });
});
