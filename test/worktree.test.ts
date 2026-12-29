import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { Worktree } from "../src/contract.ts";
import { watchSessions } from "../src/session-watch.ts";
import {
  currentOwner,
  type StoredSession,
  sessionRecordPath,
  startSession,
} from "../src/sessions.ts";
import { pruneSessions } from "../src/sessions-prune.ts";
import {
  changes,
  createWorktree,
  git,
  planWorktree,
  withWorktreeLock,
  worktreeSnapshot,
} from "../src/worktree.ts";
import { rewriteWorktreeArgs } from "../src/worktree-args.ts";
import { noCaller } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
let tmp: string, root: string, sub: string, home: string;
const previousHome = process.env.LOSOFT_TAUBE_HOME;
const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/resume-agent.ts");
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "taube-worktrees-")));
  root = join(tmp, "main");
  sub = join(root, "sub");
  home = join(tmp, "store");
  process.env.LOSOFT_TAUBE_HOME = home;
  await mkdir(sub, { recursive: true });
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.name", "Fixture");
  await git(root, "config", "user.email", "fixture@example.invalid");
  await writeFile(join(sub, "tracked"), "base\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "base");
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previousHome;
  await rm(tmp, { recursive: true, force: true });
});
async function invoke(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["node", cli, ...args], {
    cwd: root,
    env: {
      ...process.env,
      ...noCaller,
      CODEX_THREAD_ID: "test-thread",
      HOME: tmp,
      TAUBE_DISPATCHER: "fixture",
      GIT_CEILING_DIRECTORIES: tmp,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}
async function command(
  args: string[],
  success = true,
  env: Record<string, string> = {},
) {
  const { code, out, err } = await invoke(args, env);
  expect(code, err + out).toBe(success ? 0 : 1);
  return success ? JSON.parse(out) : err;
}
function dispatch(flags: string[], success = true, cwd = sub) {
  return command(
    [
      "dispatch",
      "claude",
      "--cwd",
      cwd,
      "--prompt",
      "test",
      "--output",
      "json",
      ...flags,
    ],
    success,
  );
}
const age = { dispatcher: null, apply: true, olderThan: "1d" };
async function old(id: string) {
  const path = join(home, "sessions", `${id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  record.session.startedAt = record.session.finishedAt =
    "2000-01-01T00:00:00.000Z";
  await writeFile(path, JSON.stringify(record));
}
async function managed(name = "topic", ref?: string) {
  const id = crypto.randomUUID();
  const plan = await planWorktree(sub, name, undefined, id, ref);
  await createWorktree(plan.tree, plan.common);
  const handle = await startSession("agent", plan.cwd, "fixture", id, {
    worktree: plan.tree,
  });
  await handle.finish("completed", 0);
  await old(id);
  return plan.tree;
}
async function commit(cwd: string) {
  await git(cwd, "commit", "--allow-empty", "-m", "new work");
  return (await git(cwd, "rev-parse", "HEAD")).trim();
}
function remove(tree: Worktree, apply: boolean, discardCommits = false) {
  return pruneSessions({
    dispatcher: null,
    removeWorktree: tree.rootSessionId,
    apply,
    discardCommits,
  });
}
async function adapter() {
  await writeFile(
    join(sub, ".acpxrc.json"),
    JSON.stringify({
      agents: { claude: { argv: [process.execPath, peer, "unique"] } },
    }),
  );
}

test("optional name rewrite includes the first and last argument", () => {
  expect(rewriteWorktreeArgs(["--worktree", "--prompt", "x"])).toEqual([
    "--worktree=",
    "--prompt",
    "x",
  ]);
  expect(rewriteWorktreeArgs(["--worktree"])).toEqual(["--worktree="]);
  expect(rewriteWorktreeArgs(["--worktree", "one", "--worktree=two"])).toEqual([
    "--worktree",
    "one",
    "--worktree=two",
  ]);
});
test("isolated dispatch, receipts, wait and follow-up samples", async () => {
  await adapter();
  const a = await dispatch(["--worktree", "one"]);
  const b = await dispatch([
    "--worktree=two",
    "--worktree-base",
    "HEAD",
    "--detach",
  ]);
  expect(b.worktree).toMatchObject({
    changes: null,
    changesSeq: 0,
    path: join(root, ".worktrees", "two"),
    branch: "taube/two",
    baseRef: "HEAD",
    dirtyAtStart: true,
  });
  expect(a.worktree).toMatchObject({
    path: join(root, ".worktrees", "one"),
    branch: "taube/one",
    base: (await git(root, "rev-parse", "HEAD")).trim(),
    dirtyAtStart: true,
    rootSessionId: a.sessionId,
    baseRef: "main",
    changesSeq: 2,
  });
  const waited = await command(["sessions", "wait", b.sessionId]);
  expect(waited.sessions[0].worktree.changesSeq).toBe(2);
  expect(waited.sessions[0].worktree.dirtyAtStart).toBe(true);
  const follow = await command([
    "dispatch",
    "--session",
    a.sessionId,
    "--prompt",
    "again",
    "--detach",
  ]);
  expect(follow.worktree).toEqual({
    ...a.worktree,
    changes: null,
    changesSeq: 0,
  });
  const done = await command(["sessions", "wait", follow.sessionId]);
  expect(done.sessions[0]).toMatchObject({
    cwd: join(a.worktree.path, "sub"),
    worktree: { rootSessionId: a.sessionId, changesSeq: 2, dirtyAtStart: true },
  });
  const samples = (
    await readFile(
      join(home, "worktree-changes", `${follow.sessionId}.ndjson`),
      "utf8",
    )
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(samples.map((s) => [s.seq, s.turn, s.status])).toEqual([
    [1, 1, "running"],
    [2, null, "completed"],
  ]);
  expect(await git(root, "status", "--porcelain")).toBe(
    "?? sub/.acpxrc.json\n",
  );
  expect(
    (await readFile(join(root, ".git/info/exclude"), "utf8")).split(
      "/.worktrees/",
    ),
  ).toHaveLength(2);
});
test.each(["clean", "tracked", "untracked"])(
  "snapshot compares commit identity from a %s checkout",
  async (state) => {
    const previous = (await git(root, "rev-parse", "HEAD")).trim();
    const head = await commit(root);
    await git(root, "branch", "alias", head);
    await git(root, "tag", "-am", "base alias", "same", head);
    await git(root, "update-ref", "refs/remotes/origin/main", head);
    if (state === "tracked") await writeFile(join(sub, "tracked"), "edit");
    if (state === "untracked") await writeFile(join(sub, "untracked"), "new");
    for (const ref of [
      undefined,
      "HEAD",
      "alias",
      "same",
      head,
      "origin/main",
    ]) {
      expect(await worktreeSnapshot(sub, ref)).toEqual({
        base: head,
        baseRef: ref ?? "main",
        dirtyAtStart: state !== "clean",
      });
    }
    await git(root, "update-ref", "refs/remotes/origin/main", previous);
    for (const ref of [previous, "origin/main"]) {
      expect(await worktreeSnapshot(sub, ref)).toEqual({
        base: previous,
        baseRef: ref,
        dirtyAtStart: false,
      });
    }
  },
);
test("an unborn checkout can dispatch from an explicit commit", async () => {
  await adapter();
  await git(root, "checkout", "--orphan", "new");
  for (const ref of [undefined, "HEAD"])
    await expect(worktreeSnapshot(sub, ref)).rejects.toMatchObject({
      message: `${ref ? "--worktree-base " : ""}HEAD does not name a commit in ${root}. Make a commit or pass --worktree-base REF.`,
      failure: { code: "worktree_base_unknown" },
    });
  await expect(worktreeSnapshot(sub, "unknown")).rejects.toMatchObject({
    message: `--worktree-base unknown does not name a commit in ${root}.`,
    failure: { code: "worktree_base_unknown" },
  });
  const result = await dispatch([
    "--worktree=unborn",
    "--worktree-base",
    "main",
  ]);
  expect(result.worktree).toMatchObject({
    baseRef: "main",
    dirtyAtStart: false,
  });
});
test("a broken source HEAD is a Git error even with a valid explicit base", async () => {
  await git(root, "symbolic-ref", "HEAD", "refs/heads/broken");
  await writeFile(join(root, ".git/refs/heads/broken"), `${"a".repeat(40)}\n`);
  await expect(worktreeSnapshot(sub)).rejects.toThrow("HEAD^{commit}");
  await expect(worktreeSnapshot(sub, "main")).rejects.toThrow("HEAD^{commit}");
});
test("a non-commit branch tip is not an unborn checkout", async () => {
  const blob = await git(root, "rev-parse", "main:sub/tracked");
  await git(root, "symbolic-ref", "HEAD", "refs/heads/blob");
  await writeFile(join(root, ".git/refs/heads/blob"), blob);
  await expect(worktreeSnapshot(sub, "main")).rejects.toThrow("HEAD^{commit}");
});
test("different-base dispatch leaves edits behind and preserves false on reuse", async () => {
  const oldBase = (await git(root, "rev-parse", "HEAD")).trim();
  await commit(root);
  await adapter();
  await writeFile(join(sub, "tracked"), "edited");
  const result = await dispatch([
    "--worktree=older",
    "--worktree-base",
    oldBase,
  ]);
  expect(result.worktree).toMatchObject({
    base: oldBase,
    baseRef: oldBase,
    dirtyAtStart: false,
    rootSessionId: result.sessionId,
  });
  const treeSub = join(result.worktree.path, "sub");
  expect(await readFile(join(treeSub, "tracked"), "utf8")).toBe("base\n");
  expect(await readFile(join(sub, "tracked"), "utf8")).toBe("edited");
  expect(await Bun.file(join(treeSub, ".acpxrc.json")).exists()).toBe(false);
  await writeFile(join(treeSub, "tracked"), "edit inside the worktree");
  const follow = await command([
    "dispatch",
    "--session",
    result.sessionId,
    "--prompt",
    "again",
    "--detach",
  ]);
  expect(follow.worktree).toMatchObject({
    dirtyAtStart: false,
    rootSessionId: result.sessionId,
  });
  const {
    sessions: [waited],
  } = await command(["sessions", "wait", follow.sessionId]);
  const watched = await command([
    "sessions",
    "watch",
    "--id",
    follow.sessionId,
    "--once",
  ]);
  const stored = await Bun.file(
    join(home, "sessions", `${follow.sessionId}.json`),
  ).json();
  expect(waited.status).toBe("completed");
  expect(waited.worktree.dirtyAtStart).toBe(false);
  expect(watched.session.worktree).toEqual(waited.worktree);
  expect(stored.session.worktree).toEqual(waited.worktree);
});
test.each([true, false])(
  "group preserves the shared snapshot (%s)",
  async (sameBase) => {
    const previous = (await git(root, "rev-parse", "HEAD")).trim();
    const head = await commit(root);
    const base = sameBase ? head : previous;
    await git(root, "update-ref", "refs/remotes/origin/main", base);
    await adapter();
    const { participants } = await command([
      "dispatch",
      "--target",
      "claude",
      "--target",
      "claude",
      "--detach",
      "--group",
      "comparison",
      "--cwd",
      sub,
      "--prompt",
      "test",
      "--worktree",
      "--worktree-base",
      "origin/main",
    ]);
    const { sessions } = await command([
      "sessions",
      "wait",
      "--group",
      "comparison",
    ]);
    expect(participants).toHaveLength(2);
    expect(sessions).toHaveLength(2);
    for (const member of participants) {
      const expected = {
        base,
        baseRef: "origin/main",
        dirtyAtStart: sameBase,
        rootSessionId: member.sessionId,
        branch: `taube/${member.requestId}`,
      };
      expect(member.worktree).toMatchObject(expected);
      expect(
        sessions.find(
          (session: { id: string }) => session.id === member.sessionId,
        ),
      ).toMatchObject({
        worktree: expected,
        status: "completed",
      });
    }
  },
);
const groupArgs = [
  "--target",
  "claude",
  "--target",
  "claude",
  "--detach",
  "--group",
  "comparison",
];
const detachedArgs = ["claude", "--detach", "--request-id", "retry"];
const needsRepo =
  "--worktree needs a Git repository; run it inside one or pass --cwd DIR.";
async function expectNoRegistration() {
  for (const directory of ["groups", "sessions", "request-registrations"]) {
    const files = await readdir(join(home, directory)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    expect(files).toEqual([]);
  }
  expect(await readdir(root)).not.toContain(".worktrees");
  expect(await git(root, "branch", "--list", "taube/*")).toBe("");
  expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(
    ".worktrees",
  );
}
test.each([
  ["foreground", ["claude"]],
  ["detached", detachedArgs],
  ["group", groupArgs],
] as const)(
  "worktree preflight prints once for %s dispatch",
  async (_, args) => {
    await mkdir(home);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ defaults: { output: "json" } }),
    );
    const bare = join(tmp, "bare");
    await git(tmp, "init", "--bare", bare);
    for (const [cwd, flags, code, error] of [
      [tmp, [], "worktree_not_a_repository", needsRepo],
      [bare, [], "worktree_not_a_repository", needsRepo],
      [
        sub,
        ["--worktree-base", "missing"],
        "worktree_base_unknown",
        `--worktree-base missing does not name a commit in ${root}.`,
      ],
    ] as const) {
      const request = [
        "dispatch",
        ...args,
        "--cwd",
        cwd,
        "--prompt",
        "test",
        "--worktree",
        ...flags,
      ];
      expect(await invoke([...request, "--output", "text"])).toEqual({
        code: 1,
        out: "",
        err: `taube: ${error}\n`,
      });
      const result = await invoke(request);
      expect(result.code, result.err).toBe(1);
      expect(result.err).toBe("");
      const envelope = JSON.parse(result.out);
      expect(envelope).toMatchObject({
        sessionId: null,
        promptDelivered: false,
        status: "failed",
        exitCode: 1,
        error,
      });
      expect(envelope.failure).toEqual({ code });
      if (request.includes("--detach")) expect(envelope.errorCode).toBe(code);
    }
    await expectNoRegistration();
  },
);
test.each([
  ["detached", detachedArgs],
  ["group", groupArgs],
] as const)(
  "worktree preflight permits a clean %s retry from a nested directory",
  async (kind, args) => {
    await adapter();
    const request = [
      "dispatch",
      ...args,
      "--cwd",
      sub,
      "--prompt",
      "test",
      "--worktree",
      "--worktree-base",
      "later",
      "--output",
      "json",
    ];
    const failed = await invoke(request);
    expect(JSON.parse(failed.out).failure.code).toBe("worktree_base_unknown");
    await expectNoRegistration();
    await git(root, "branch", "later");
    const receipt = await command(request);
    const { sessions } = await command([
      "sessions",
      "wait",
      ...(kind === "group" ? ["--group", "comparison"] : [receipt.sessionId]),
    ]);
    expect(sessions).toHaveLength(kind === "group" ? 2 : 1);
    for (const session of sessions) {
      expect(session.status).toBe("completed");
      expect(session.cwd).toBe(join(session.worktree.path, "sub"));
    }
    if (kind === "detached") {
      await git(root, "branch", "-D", "later");
      expect(await command(request)).toEqual(receipt);
    }
  },
);
test("worktree preflight preserves cwd and Git errors", async () => {
  await expect(worktreeSnapshot(join(tmp, "missing"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await writeFile(join(root, ".git/config"), "[invalid\n");
  await expect(worktreeSnapshot(sub)).rejects.toMatchObject({ code: 128 });
});
test("worktree preflight distinguishes a non-commit base from a Git access failure", async () => {
  await expect(worktreeSnapshot(sub, "HEAD^{tree}")).rejects.toMatchObject({
    failure: { code: "worktree_base_unknown" },
  });
  const gitPath = Bun.which("git");
  await writeFile(
    join(tmp, "git"),
    `#!/bin/sh
if [ "$2" = "--verify" ]; then
  echo "error: unable to read ref: Permission denied" >&2
  exit 1
fi
exec "${gitPath}" "$@"
`,
    { mode: 0o755 },
  );
  const result = await invoke(
    [
      "dispatch",
      "claude",
      "--prompt",
      "test",
      "--worktree",
      "--worktree-base",
      "main",
      "--output",
      "json",
    ],
    { PATH: `${tmp}:${process.env.PATH}` },
  );
  expect(result.code).toBe(1);
  expect(result.err).toContain("Permission denied");
  expect(JSON.parse(result.out).failure).toBeUndefined();
  await expectNoRegistration();
});
test("preflight rejects invalid names, refs, collisions and non-repositories before registration", async () => {
  await adapter();
  for (const flags of [
    ["--worktree", "../bad"],
    ["--request-id", "bad/id", "--worktree"],
    ["--worktree-base", "HEAD"],
    ["--worktree", "--worktree-base", "unknown"],
  ])
    await dispatch(flags, false);
  await git(root, "branch", "taube/taken");
  await dispatch(["--worktree=taken"], false);
  await dispatch(["--worktree"], false, tmp);
  expect(await Bun.file(join(sub, "trace")).exists()).toBe(false);
  expect(await readdir(join(home, "sessions")).catch(() => [])).toEqual([]);
  const a = await dispatch(["--request-id", "named", "--worktree"]);
  expect(a.worktree.branch).toBe("taube/named");
  const b = await dispatch(["--worktree"]);
  expect(b.worktree.branch).toBe(`taube/run-${b.sessionId.slice(0, 8)}`);
});
test.each(["unchanged", "moved"])(
  "failed worktree add rolls back only the original branch (%s)",
  async (state) => {
    await adapter();
    const ref = "refs/heads/taube/five";
    const base = (await git(root, "rev-parse", "HEAD")).trim();
    const moved = await commit(root);
    // Fail during checkout, including when directory permissions are bypassed.
    await writeFile(
      join(root, ".git/info/attributes"),
      "tracked filter=fail\n",
    );
    await git(root, "config", "filter.fail.required", "true");
    await git(root, "config", "filter.fail.clean", "cat");
    await git(
      root,
      "config",
      "filter.fail.smudge",
      state === "moved"
        ? `git update-ref ${ref} ${moved} ${base} && exit 1`
        : "false",
    );
    const flags = ["--worktree", "five", "--worktree-base", base];
    expect(await dispatch(flags, false)).toContain("worktree add");
    const records = (await readdir(join(home, "sessions"))).filter((file) =>
      file.endsWith(".json"),
    );
    expect(records).toHaveLength(1);
    expect(
      JSON.parse(await readFile(join(home, "sessions", records[0]), "utf8"))
        .session.status,
    ).toBe("failed");
    if (state === "moved") {
      expect((await git(root, "rev-parse", ref)).trim()).toBe(moved);
    } else {
      expect(await git(root, "branch", "--list", "taube/five")).toBe("");
      await rm(join(root, ".git/info/attributes"));
      expect((await dispatch(flags)).worktree.branch).toBe("taube/five");
    }
  },
);
test("a failing post-checkout hook leaves the checked-out branch intact", async () => {
  const { tree, common } = await planWorktree(
    sub,
    "five",
    undefined,
    crypto.randomUUID(),
  );
  const hook = join(root, ".git/hooks/post-checkout");
  await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await expect(createWorktree(tree, common)).rejects.toThrow("worktree add");
  expect((await git(tree.path, "rev-parse", "HEAD")).trim()).toBe(tree.base);
});
test("worktree creation preserves a branch claimed after preflight", async () => {
  const { tree, common } = await planWorktree(
    sub,
    "five",
    undefined,
    crypto.randomUUID(),
  );
  await git(root, "branch", tree.branch, tree.base);
  await expect(createWorktree(tree, common)).rejects.toThrow("already exists");
  expect((await git(root, "rev-parse", tree.branch)).trim()).toBe(tree.base);
});
test("main checkout discovery and Git-assigned marker directory", async () => {
  const other = join(tmp, "topic");
  await git(root, "worktree", "add", "--detach", other);
  const plan = await planWorktree(
    join(other, "sub"),
    "topic",
    undefined,
    crypto.randomUUID(),
  );
  expect(plan.cwd).toBe(join(root, ".worktrees/topic/sub"));
  await createWorktree(plan.tree, plan.common);
  const admin = (
    await git(plan.tree.path, "rev-parse", "--absolute-git-dir")
  ).trim();
  expect(admin).not.toBe(
    (await git(other, "rev-parse", "--absolute-git-dir")).trim(),
  );
  expect(
    JSON.parse(await readFile(join(admin, "taube.json"), "utf8")).rootSessionId,
  ).toBe(plan.tree.rootSessionId);
  expect(
    await Bun.file(join(root, ".git/worktrees/topic/taube.json")).exists(),
  ).toBe(false);
  const separate = join(tmp, "separate"),
    linked = join(tmp, "linked");
  await git(
    root,
    "clone",
    "--separate-git-dir",
    join(tmp, "admin"),
    root,
    separate,
  );
  expect(
    (await planWorktree(join(separate, "sub"), "one", undefined, "id")).cwd,
  ).toBe(join(separate, ".worktrees/one/sub"));
  await git(separate, "worktree", "add", "--detach", linked);
  await expect(planWorktree(linked, "one", undefined, "id")).rejects.toThrow(
    "Cannot find the main checkout",
  );
  await git(
    root,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    separate,
    "module",
  );
  const module = join(root, "module");
  await git(module, "worktree", "add", "--detach", join(tmp, "mod-link"));
  for (const checkout of [module, join(tmp, "mod-link")])
    expect(
      (await planWorktree(join(checkout, "sub"), "one", undefined, "id")).cwd,
    ).toBe(join(module, ".worktrees/one/sub"));
});
test("dirty and committed work survives age prune; explicit discard previews the loss", async () => {
  const tree = await managed("changes", "HEAD");
  await writeFile(join(tree.path, "sub/tracked"), "new\nmore\n");
  await writeFile(join(tree.path, "binary"), Buffer.from([0, 5]));
  expect(await changes(tree)).toMatchObject({
    files: 2,
    added: 2,
    removed: 1,
    uncommitted: 2,
  });
  expect(await pruneSessions(age)).toMatchObject({
    keptWorktrees: [{ reason: "commits" }],
    deletedCount: 0,
  });
  await git(tree.path, "add", ".");
  await git(tree.path, "commit", "-m", "edits");
  expect(await pruneSessions(age)).toMatchObject({
    keptWorktrees: [{ reason: "commits" }],
    deletedCount: 0,
  });
  expect(await changes(tree)).toMatchObject({ commits: 1, merged: false });
  expect(await remove(tree, false, true)).toMatchObject({
    commits: [expect.stringContaining("edits")],
  });
  await writeFile(join(tree.path, "local"), "untracked");
  await remove(tree, true);
  expect(await changes(tree)).toMatchObject({
    exists: false,
    commits: 1,
    merged: false,
    files: null,
    uncommitted: null,
  });
  const other = await managed("discard");
  await commit(other.path);
  await remove(other, true, true);
  expect(await changes(other)).toMatchObject({
    exists: false,
    commits: null,
    merged: null,
  });
  expect(await git(root, "symbolic-ref", "--short", "HEAD")).toBe("main\n");
  expect(
    await Bun.file(
      join(home, "sessions", `${other.rootSessionId}.json`),
    ).exists(),
  ).toBe(true);
  await command(["sessions", "prune", "--discard-commits", "--all"], false);
});
test("change counts follow renames, untracked text and links, and merges", async () => {
  const tree = await managed("counts", "HEAD");
  await git(tree.path, "mv", "sub/tracked", "sub/moved");
  await writeFile(join(tree.path, "lines"), "one\ntwo\n");
  await writeFile(join(tree.path, "open"), "one\ntwo");
  await writeFile(join(tree.path, "empty"), "");
  await symlink("link-target", join(tree.path, "link"));
  expect(await changes(tree)).toEqual({
    exists: true,
    files: 5,
    added: 5,
    removed: 0,
    commits: 0,
    uncommitted: 5,
    merged: false,
  });
  await git(tree.path, "add", ".");
  await git(tree.path, "commit", "-m", "counts");
  await git(root, "merge", "--ff-only", tree.branch);
  expect(await changes(tree)).toMatchObject({ commits: 1, merged: true });
});
test("unmerged base and detached HEAD retention", async () => {
  await git(root, "switch", "-c", "other");
  const base = await commit(root);
  await git(root, "switch", "main");
  await git(root, "branch", "-D", "other");
  const clean = await managed("clean", base);
  expect(await pruneSessions({ ...age, apply: false })).toMatchObject({
    selectedWorktrees: [{ base, branch: clean.branch }],
  });
  expect(await pruneSessions(age)).toMatchObject({ deletedCount: 1 });
  expect((await changes(clean)).commits).toBeNull();
  const detached = await managed("detached", base);
  await git(detached.path, "checkout", "--detach");
  await expect(remove(detached, true)).rejects.toThrow("--discard-commits");
  const orphan = await commit(detached.path);
  expect(await pruneSessions(age)).toMatchObject({
    keptWorktrees: [{ reason: "detached" }],
  });
  await expect(remove(detached, true)).rejects.toThrow("--discard-commits");
  expect(await remove(detached, false, true)).toMatchObject({
    commits: [expect.stringContaining(orphan.slice(0, 7))],
  });
});
test("pruned root and reused path reject stale continuation and cleanup", async () => {
  await adapter();
  const source = await dispatch(["--worktree=again"]);
  const follow = await command([
    "sessions",
    "resume",
    source.sessionId,
    "--prompt",
    "follow",
    "--output",
    "json",
  ]);
  // Reusing the name requires releasing the branch as well as the checkout.
  await remove(source.worktree, true, true);
  expect(await git(root, "branch", "--list", source.worktree.branch)).toBe("");
  await old(source.sessionId);
  await pruneSessions(age);
  const replacement = await dispatch(["--worktree=again"]);
  const replacementTip = await commit(replacement.worktree.path);
  const activeRun = await startSession(
    "agent",
    replacement.worktree.path,
    "other",
  );
  try {
    await old(follow.sessionId);
    expect(
      await command(
        ["sessions", "resume", follow.sessionId, "--prompt", "again"],
        false,
      ),
    ).toContain("no longer exists");
    expect(
      await command(
        [
          "sessions",
          "prune",
          "--remove-worktree",
          follow.sessionId,
          "--discard-commits",
          "--apply",
          "--all",
        ],
        false,
      ),
    ).toContain("belongs to another dispatch");
    for (const apply of [false, true])
      expect(await pruneSessions({ ...age, apply })).toMatchObject({
        keptWorktrees: [{ sessionId: follow.sessionId, reason: "missing" }],
      });
    expect(
      await git(replacement.worktree.path, "rev-parse", "--abbrev-ref", "HEAD"),
    ).toBe("taube/again\n");
    expect(
      (await git(root, "rev-parse", replacement.worktree.branch)).trim(),
    ).toBe(replacementTip);
  } finally {
    await activeRun.finish("completed", 0);
  }
});
test("orphaned adapters and legacy cwd-only sessions retain the checkout and lease evidence", async () => {
  const tree = await managed();
  const handle = await startSession("agent", join(tree.path, "sub"), "foreign");
  await handle.finish("interrupted", 130, { failure: { code: "owner_lost" } });
  await old(handle.id);
  const path = sessionRecordPath({ id: handle.id, dispatcher: "foreign" });
  const stored: StoredSession = JSON.parse(await readFile(path, "utf8"));
  const owner = await currentOwner();
  const child = Bun.spawn(["sleep", "30"], { detached: true });
  try {
    for (const adapterProcess of [
      undefined,
      "starting" as const,
      { pid: child.pid, pgid: child.pid },
    ]) {
      await writeFile(
        path,
        JSON.stringify({
          ...stored,
          owner,
          session: { ...stored.session, adapterProcess },
        }),
      );
      await expect(remove(tree, true, true)).rejects.toThrow(
        `in use by session ${handle.id}`,
      );
      for (const apply of [false, true])
        expect(await pruneSessions({ ...age, apply })).toMatchObject({
          keptWorktrees: [{ reason: "active" }],
          keptSessions: [{ sessionId: handle.id, reason: "worktree" }],
          deletedCount: 0,
        });
    }
    const lease = join(home, "leases", handle.id);
    await writeFile(lease, "");
    await utimes(lease, new Date(0), new Date(0));
    await writeFile(
      path,
      JSON.stringify({
        owner: { ...owner, pidNamespace: "other", lease: true },
        session: {
          ...stored.session,
          status: "running",
          failure: undefined,
          finishedAt: null,
          exitCode: null,
          adapterProcess: "starting",
        },
      }),
    );
    await expect(remove(tree, true)).rejects.toThrow(
      `in use by session ${handle.id}`,
    );
    expect(JSON.parse(await readFile(path, "utf8")).session.failure.code).toBe(
      "owner_lost",
    );
  } finally {
    child.kill();
    await child.exited;
  }
});
test("watch replays coalesced samples before replacement snapshots using sample status", async () => {
  const tree = await managed();
  const run = await startSession("agent", tree.path, null, undefined, {
    worktree: tree,
  });
  const watches = [undefined, "running"].map((status) =>
    watchSessions({ dispatcher: null, status }),
  );
  try {
    for (const watch of watches)
      expect((await watch.next()).value?.type).toBe("snapshot");
    await run.sample(1, "running");
    await writeFile(join(tree.path, "new"), "line\n");
    await run.sample(2, "running");
    await rm(join(tree.path, "new"));
    await run.sample(3, "running");
    await run.sample(null, "completed");
    await run.finish("completed", 0);
    await rm(join(home, "sessions", `${tree.rootSessionId}.json`));
    for (const [index, watch] of watches.entries()) {
      for (const [n, added] of (index ? [0, 1, 0] : [0, 1, 0, 0]).entries())
        expect((await watch.next()).value).toMatchObject({
          type: "status",
          session: {
            status: n === 3 ? "completed" : "running",
            worktree: { changesSeq: n + 1, changes: { added } },
          },
        });
      expect((await watch.next()).value?.type).toBe("snapshot");
    }
  } finally {
    for (const watch of watches) await watch.return();
  }
});

test.each(["moved", "checked-out"])(
  "compare-and-delete race retains branch (%s) and holds the path lock",
  async (reason) => {
    const tree = await managed();
    const other = join(tmp, "other");
    await git(root, "worktree", "add", "--detach", other);
    const moved = await commit(other);
    const bin = join(tmp, "bin");
    await mkdir(bin);
    const original = process.env.PATH;
    const shim = join(bin, "git"),
      realGit = Bun.which("git");
    await writeFile(
      shim,
      `#!/bin/sh
if [ "$1" = update-ref ] && [ "$2" = -d ]; then
  touch "$GIT_TEST_BARRIER/entered"
  while [ ! -f "$GIT_TEST_BARRIER/go" ]; do sleep 0.02; done
fi
exec "${realGit}" "$@"
`,
    );
    await chmod(shim, 0o755);
    process.env.PATH = `${bin}:${original}`;
    process.env.GIT_TEST_BARRIER = tmp;
    let competing = false;
    try {
      const pruning = pruneSessions(age);
      while (!(await Bun.file(join(tmp, "entered")).exists()))
        await Bun.sleep(20);
      const lock = withWorktreeLock(tree.path, async () => {
        competing = true;
      });
      if (reason === "moved")
        await git(
          root,
          "update-ref",
          `refs/heads/${tree.branch}`,
          moved,
          tree.base,
        );
      else await git(other, "switch", tree.branch);
      await Bun.sleep(120);
      expect(competing).toBe(false);
      await writeFile(join(tmp, "go"), "");
      expect(await pruning).toMatchObject({
        deletedCount: 1,
        keptBranches: [{ branch: tree.branch, reason }],
      });
      await lock;
      expect((await git(root, "rev-parse", tree.branch)).trim()).toBe(
        reason === "moved" ? moved : tree.base,
      );
    } finally {
      await writeFile(join(tmp, "go"), "");
      process.env.PATH = original;
      delete process.env.GIT_TEST_BARRIER;
    }
  },
);
test.each([false, true])(
  "an already checked-out branch survives worktree removal with discard-commits=%s",
  async (discard) => {
    const tree = await managed();
    await git(
      root,
      "worktree",
      "add",
      "--force",
      join(tmp, "other"),
      tree.branch,
    );
    expect(await remove(tree, true, discard)).toMatchObject({
      keptBranches: [{ branch: tree.branch, reason: "checked-out" }],
    });
    expect((await git(root, "rev-parse", tree.branch)).trim()).toBe(tree.base);
  },
);
test("follow-up registration and removal serialize in both orders", async () => {
  await adapter();
  const source = await dispatch(["--worktree=locked"]);
  const tree = source.worktree;
  const registering = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const started = withWorktreeLock(tree.path, async () => {
    registering.resolve();
    await release.promise;
    return startSession("agent", join(tree.path, "sub"), "foreign", undefined, {
      worktree: tree,
      resumedFromSessionId: source.sessionId,
    });
  });
  await registering.promise;
  const refused = remove(tree, true).then(
    () => "",
    (error) => error.message,
  );
  release.resolve();
  const follow = await started;
  try {
    expect(await refused).toBe(
      `Worktree ${tree.path} is in use by session ${follow.id}.`,
    );
  } finally {
    await follow.finish("completed", 0);
  }
  const before = await readdir(join(home, "sessions"));
  await remove(tree, true);
  expect(
    await command(
      ["sessions", "resume", source.sessionId, "--prompt", "again"],
      false,
    ),
  ).toContain(
    `Worktree ${tree.path} of session ${source.sessionId} no longer exists.`,
  );
  expect((await readdir(join(home, "sessions"))).sort()).toEqual(before.sort());
});

test("sample errors preserve counts and clear after recovery", async () => {
  const tree = await managed("sample");
  // An explicitly recorded ref can disappear after a turn.
  await commit(tree.path);
  const runner = await startSession("agent", tree.path, null, undefined, {
    worktree: tree,
  });
  await runner.sample(1, "running");
  const prior = runner.worktree;
  await git(root, "branch", "-m", "renamed");
  await runner.sample(2, "running");
  expect(runner.worktree?.changes).toEqual(prior?.changes);
  expect(runner.worktree?.changesError).toBeTruthy();
  await git(root, "branch", "main", tree.base);
  await runner.sample(3, "running");
  expect(runner.worktree?.changesError).toBeUndefined();
  expect(runner.worktree?.changesSeq).toBe(2);
  await runner.finish("completed", 0);
});
test("CLI reference documents destructive prune and interrupted ref repair", async () => {
  const text = await readFile(
    resolve(
      import.meta.dir,
      "../plugins/taube/skills/taube-docs/references/cli.md",
    ),
    "utf8",
  );
  for (const term of [
    "--discard-commits",
    "reflog",
    "git branch taube/<name> <base>",
  ])
    expect(text).toContain(term);
});

type WatchEvent = ReturnType<typeof JSON.parse>;

function reportsQueuedSession(observed: WatchEvent) {
  return (
    observed.session?.status === "queued" ||
    observed.sessions?.some((s: { status: string }) => s.status === "queued")
  );
}

// Makes the blocking session look owned by a dead foreign process.
async function loseBlockerOwner(blockerId: string) {
  const blockerPath = sessionRecordPath({
    id: blockerId,
    dispatcher: "fixture",
  });
  const dead = JSON.parse(await readFile(blockerPath, "utf8"));
  dead.owner.pidNamespace = "foreign";
  await utimes(join(home, "leases", blockerId), new Date(0), new Date(0));
  await writeFile(blockerPath, JSON.stringify(dead));
}

async function waitForTraceWhileRunning(
  trace: string,
  text: string,
  runner: { exitCode: number | null },
  diagnostic: Promise<string>,
) {
  while (
    !(
      await Bun.file(trace)
        .text()
        .catch(() => "")
    ).includes(text)
  ) {
    if (runner.exitCode !== null) throw new Error(await diagnostic);
    await Bun.sleep(20);
  }
}

// Reads the watch stream up to the session's completion and returns the
// status, changesSeq and added count of every worktree sample.
async function worktreeSamples(
  next: () => Promise<WatchEvent>,
  id: string,
  response: Promise<string>,
) {
  const samples = [];
  for (;;) {
    const event = await next(),
      record = event.session;
    if (record?.worktree?.changesSeq)
      samples.push([
        record.status,
        record.worktree.changesSeq,
        record.worktree.changes.added,
      ]);
    if (record?.status === "completed" && record.id === id) {
      expect(record.worktree).toEqual(JSON.parse(await response).worktree);
      return samples;
    }
  }
}

// Set TAUBE_MONITOR_SOURCE to a Monitor source archive to verify its actual
// stream decoder.
async function expectMonitorDecodes(stream: string[]) {
  if (!process.env.TAUBE_MONITOR_SOURCE) return;
  const { readEvents } = await import(
    resolve(process.env.TAUBE_MONITOR_SOURCE, "src/events.ts")
  );
  const decoded = [];
  for await (const event of readEvents(
    Readable.from([Buffer.from(`${stream.join("\n")}\n`)]),
    (_session: unknown, value: unknown) => value,
  ))
    decoded.push(event);
  expect(decoded).toEqual(stream.map((line) => JSON.parse(line)));
}

test("built watch stream reports both live turns and the terminal sample", async () => {
  const trace = join(tmp, "calls"),
    release = join(tmp, "release");
  await writeFile(
    join(sub, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        claude: {
          argv: [
            process.execPath,
            resolve(import.meta.dir, "../fixtures/session-send-agent.ts"),
          ],
        },
      },
    }),
  );
  const env = {
    ...process.env,
    ...noCaller,
    CODEX_THREAD_ID: "test-thread",
    TAUBE_DISPATCHER: "fixture",
    TAUBE_TEST_SEND_TRACE: trace,
    TAUBE_TEST_SEND_RELEASE: release,
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      defaults: {},
      origin: { hostname: "remote-sender" },
    }),
  };
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ maxSessions: 1 }),
  );
  const blocker = await startSession("agent", root, "fixture");
  const bin = resolve(import.meta.dir, "../dist/cli.js");
  const runner = Bun.spawn(
    [
      "node",
      bin,
      "dispatch",
      "claude",
      "--cwd",
      sub,
      "--worktree=turns",
      "--prompt",
      "hold initial turn",
      "--output",
      "json",
    ],
    { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: scaled(20000) },
  );
  const response = new Response(runner.stdout).text();
  const diagnostic = new Response(runner.stderr).text();
  const watcher = Bun.spawn(["node", bin, "sessions", "watch", "--all"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines = createInterface({ input: Readable.from(watcher.stdout) });
  const events = lines[Symbol.asyncIterator]();
  const stream: string[] = [];
  async function next() {
    const { value, done } = await events.next();
    if (done) throw new Error("Watch ended before the terminal event.");
    stream.push(value);
    return JSON.parse(value);
  }
  try {
    let observed = await next();
    expect(observed.type).toBe("snapshot");
    expect(
      observed.sessions.find(
        (session: { id: string }) => session.id === blocker.id,
      ),
    ).not.toHaveProperty("origin");
    while (!reportsQueuedSession(observed)) observed = await next();
    await loseBlockerOwner(blocker.id);
    while ((await next()).session?.failure?.code !== "owner_lost") {}
    await blocker.finish("interrupted", 130);
    await waitForTraceWhileRunning(
      trace,
      "hold initial turn",
      runner,
      diagnostic,
    );
    const records = await readdir(join(home, "sessions"));
    const id = records
      .find((name) => name.endsWith(".json") && name !== `${blocker.id}.json`)
      ?.slice(0, -5);
    if (!id) throw new Error("Missing session record.");
    const queued = await command(
      ["dispatch", "--session", id, "--prompt", "hold next turn"],
      true,
      {
        TAUBE_REMOTE_REQUEST: JSON.stringify({
          defaults: {},
          origin: { hostname: "another-sender" },
        }),
      },
    );
    expect(queued).toMatchObject({ sessionId: id, status: "queued" });
    await writeFile(join(root, ".worktrees/turns/local"), "one\n");
    await writeFile(release, "");
    while (!(await Bun.file(trace).text()).includes("hold next turn"))
      await Bun.sleep(20);
    await rm(join(root, ".worktrees/turns/local"));
    await writeFile(`${release}-next`, "");
    expect(await runner.exited, await diagnostic).toBe(0);
    expect(await worktreeSamples(next, id, response)).toEqual([
      ["running", 1, 1],
      ["running", 2, 0],
      ["completed", 3, 0],
    ]);
    const terminal = JSON.parse(stream.at(-1) ?? "{}");
    expect(terminal.session).toMatchObject({
      id,
      status: "completed",
      origin: { hostname: "remote-sender" },
    });
    await expectMonitorDecodes(stream);
    await expectMonitorDecodes(
      stream.map((line) =>
        JSON.stringify(JSON.parse(line), (key, value) =>
          key === "origin" ? undefined : value,
        ),
      ),
    );
  } finally {
    watcher.kill();
    lines.close();
    if (runner.exitCode === null) runner.kill();
    await Promise.all([runner.exited, watcher.exited]);
  }
});

test("queued follow-up and terminal slot holder prevent worktree removal", async () => {
  const tree = await managed();
  const session = await startSession("agent", tree.path, "fixture", undefined, {
    worktree: tree,
    queued: true,
    resumedFromSessionId: tree.rootSessionId,
  });
  const dir = join(home, "slots/local/global");
  await mkdir(dir, { recursive: true });
  for (const status of ["queued", "terminal"]) {
    if (status === "terminal") {
      await writeFile(
        join(dir, "0"),
        JSON.stringify({
          sessionId: session.id,
          owner: session.owner,
          adapter: "starting",
        }),
      );
      await session.finish("completed", 0);
    }
    for (const discard of [false, true])
      await expect(remove(tree, true, discard)).rejects.toThrow(
        `Worktree ${tree.path} is in use by session ${session.id}.`,
      );
  }
});

test("group worktrees share a base and only the discarded branch loses commits", async () => {
  await adapter();
  const { participants } = await command([
    "dispatch",
    "--worktree",
    "--target",
    "claude",
    "--target",
    "claude",
    "--group",
    "compare",
    "--detach",
    "--cwd",
    sub,
    "--prompt",
    "test",
  ]);
  const base = (await git(root, "rev-parse", "HEAD")).trim();
  const { sessions } = await command([
    "sessions",
    "wait",
    "--group",
    "compare",
    "--timeout-ms",
    "10000",
  ]);
  const follow = await command([
    "dispatch",
    "--session",
    participants[0].sessionId,
    "--prompt",
    "again",
    "--detach",
  ]);
  const latest = await command(["sessions", "wait", "--group", "compare"]);
  expect(latest.sessions.map((s: { id: string }) => s.id)).toEqual([
    follow.sessionId,
    participants[1].sessionId,
  ]);
  expect(latest.sessions[0].group).toEqual(sessions[0].group);
  const exact = await command([
    "sessions",
    "wait",
    "--group",
    "compare",
    "--exact",
  ]);
  expect(exact.sessions[0].id).toBe(participants[0].sessionId);
  for (const [i, p] of participants.entries()) {
    const name = `compare.${p.label}`;
    expect(p.worktree).toMatchObject({
      base,
      path: join(root, ".worktrees", name),
      branch: `taube/${name}`,
      changes: null,
    });
    expect(sessions[i].worktree.changes).toBeTruthy();
    await git(p.worktree.path, "add", ".");
    await commit(p.worktree.path);
    const path = sessionRecordPath(sessions[i]);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.session.startedAt = record.session.finishedAt =
      "2000-01-01T00:00:00.000Z";
    await writeFile(path, JSON.stringify(record));
  }
  const pruned = await command([
    "sessions",
    "prune",
    "--older-than",
    "1d",
    "--apply",
  ]);
  expect(pruned.keptWorktrees.map((w: { reason: string }) => w.reason)).toEqual(
    ["commits", "commits"],
  );
  const discard = [
    "sessions",
    "prune",
    "--remove-worktree",
    participants[0].sessionId,
    "--discard-commits",
  ];
  await command(discard);
  await command([...discard, "--apply"]);
  expect(
    await Bun.file(join(participants[0].worktree.path, ".git")).exists(),
  ).toBe(false);
  await expect(
    git(root, "rev-parse", "--verify", participants[0].worktree.branch),
  ).rejects.toThrow();
  expect(
    await Bun.file(join(participants[1].worktree.path, ".git")).exists(),
  ).toBe(true);
  expect(
    (await git(root, "rev-parse", participants[1].worktree.branch)).trim(),
  ).not.toBe(base);
});

function barrierCli(args: string[], phase: string) {
  return Bun.spawn(
    [
      "node",
      "--require",
      resolve(import.meta.dir, "fixtures/worktree-barrier.cjs"),
      cli,
      ...args,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        ...noCaller,
        CODEX_THREAD_ID: "fixture",
        HOME: tmp,
        LOSOFT_TAUBE_HOME: home,
        TAUBE_TEST_TREE_PHASE: phase,
        TAUBE_OFFLINE: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}
async function atBarrier(phase: string, child: ReturnType<typeof barrierCli>) {
  const path = join(home, `${phase}.ready`);
  for (let i = 0; i < 350; i++) {
    if (await Bun.file(path).exists()) return path;
    if (child.exitCode !== null)
      throw Error(
        (await new Response(child.stderr).text()) +
          (await new Response(child.stdout).text()),
      );
    await Bun.sleep(20);
  }
  throw Error(`Missing ${phase} worktree fixture barrier`);
}
for (const first of ["registered", "removing"]) {
  test(`foreign cwd-only admission serializes with removal, first ${first}`, async () => {
    const tree = await managed();
    const subdir = join(tree.path, "sub");
    await writeFile(
      join(subdir, ".acpxrc.json"),
      JSON.stringify({
        agents: { fixture: { argv: [process.execPath, peer, "unique"] } },
      }),
    );
    const alias = join(tmp, "alias");
    await symlink(subdir, alias, "dir");
    const open = [
      "dispatch",
      "fixture",
      "--installed-only",
      "--dispatcher",
      "foreign",
      "--request-id",
      "opening",
      "--prompt",
      "hold-prompt",
      "--cwd",
      alias,
      "--output",
      "json",
    ];
    const prune = [
      "sessions",
      "prune",
      "--dispatcher",
      "fixture",
      "--apply",
      "--remove-worktree",
      tree.rootSessionId,
    ];
    const admitting = first === "registered";
    const leader = barrierCli(admitting ? open : prune, first);
    let follower: ReturnType<typeof barrierCli> | undefined;
    try {
      const ready = await atBarrier(first, leader);
      follower = barrierCli(admitting ? prune : open, "waiting");
      await atBarrier("waiting", follower);
      await writeFile(`${ready}.go`, "");
      expect(await follower.exited).toBe(1);
      if (admitting) {
        expect(await new Response(follower.stderr).text()).toContain("in use");
        const records = await import("../src/sessions.ts").then((m) =>
          m.listSessions(),
        );
        expect(records.find((r) => r.dispatcher === "foreign")).toMatchObject({
          cwd: subdir,
        });
        expect(await Bun.file(join(tree.path, ".git")).exists()).toBe(true);
      } else {
        expect(await leader.exited).toBe(0);
        const records = await import("../src/sessions.ts").then((m) =>
          m.listSessions(),
        );
        expect(records.some((r) => r.dispatcher === "foreign")).toBe(false);
      }
    } finally {
      await writeFile(join(home, `${first}.ready.go`), "");
      if (follower && follower.exitCode === null) follower.kill("SIGINT");
      if (leader.exitCode === null) leader.kill("SIGINT");
      await Promise.all([leader.exited, follower?.exited]);
    }
  });
}

for (const phase of ["registered", "marked"]) {
  test(`reconciles an actual opening process killed at ${phase}`, async () => {
    const { WorkflowTrees } = await import("../src/workflow-trees.ts");
    const { createRun, replay, withRunWriter } = await import(
      "../src/workflow-journal.ts"
    );
    const { listSessions } = await import("../src/sessions.ts");
    const runId = `wf-${crypto.randomUUID()}`;
    await adapter();
    await git(root, "add", "sub/.acpxrc.json");
    await git(root, "commit", "-m", "fixture adapter");
    const step = "loop#1.fan[0]";
    const opening = {
      step,
      runId,
      requestId: "d0001",
      depth: 1,
      cwd: "",
      target: "claude",
      edits: false,
      prompt: "x",
    };
    const checkout = await createRun(
      runId,
      {
        cwd: sub,
        settings: {},
        workflow: {},
        limits: {},
        inputs: {},
        ownerDispatcher: null,
        caller: { source: "unknown", host: null, conversationId: null },
      },
      async (w) => {
        const trees = await WorkflowTrees.create(w, sub);
        await trees.plan(step, trees.checkout.tree.base);
        const turn: import("../src/workflow-dispatch.ts").WorkflowTurn = {
          ...opening,
          cwd: trees.checkout.cwd,
        };
        await trees.place(step, turn);
        w.append("dispatch_started", step, { requestId: turn.requestId });
        await expect(
          trees.place(step, { ...turn, requestId: "d0002" }),
        ).rejects.toThrow("active or unknown");
        const child = barrierCli(
          [
            "dispatch",
            "claude",
            "--installed-only",
            "--cwd",
            turn.cwd,
            "--dispatcher",
            runId,
            "--request-id",
            turn.requestId,
            "--worktree",
            String(turn.worktree),
            "--worktree-base",
            String(turn.base),
            "--prompt",
            "fixture",
          ],
          phase,
        );
        try {
          await atBarrier(phase, child);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
        }
        return trees.checkout;
      },
    );
    const creator = (await listSessions()).find((r) => r.dispatcher === runId);
    expect(creator?.id).toBeTruthy();
    if (!creator?.worktree) throw Error("Missing registered creator");
    const tree = creator.worktree;
    await expect(remove(tree, true)).rejects.toThrow("claimed");
    const filename = sessionRecordPath(creator);
    const stored = JSON.parse(await readFile(filename, "utf8"));
    stored.session = {
      ...creator,
      finishedAt: "2000-01-02T00:00:00.000Z",
      startedAt: "2000-01-01T00:00:00.000Z",
    };
    await writeFile(filename, JSON.stringify(stored));
    expect(
      (await pruneSessions({ ...age, dispatcher: runId })).keptWorktrees,
    ).toContainEqual({
      sessionId: creator.id,
      path: tree.path,
      branch: tree.branch,
      reason: "claimed",
    });
    expect(await Bun.file(filename).exists()).toBe(true);
    expect(replay(runId).events.some((e) => e.type === "worktree_bound")).toBe(
      false,
    );
    await withRunWriter(runId, async (w) => {
      const trees = new WorkflowTrees(w, checkout);
      const retry: import("../src/workflow-dispatch.ts").WorkflowTurn = {
        ...opening,
        cwd: checkout.cwd,
        requestId: "d0002",
      };
      if (phase === "registered") {
        const admin = join(checkout.common, "worktrees", "orphan-fixture");
        await mkdir(admin);
        await writeFile(
          join(admin, "taube.json"),
          JSON.stringify({ rootSessionId: creator.id, base: tree.base }),
        );
        await expect(trees.place(step, retry)).rejects.toThrow(
          "marker still exists",
        );
        await rm(admin, { recursive: true });
      }
      await trees.place(step, retry);
      const history = replay(runId).events;
      if (phase === "registered") {
        expect(retry.worktree).toBeTruthy();
        expect(history.at(-1)?.data.requestId).toBe("d0002");
        expect(history.at(-1)?.type).toBe("worktree_claimed");
      } else {
        expect(retry.worktree).toBeUndefined();
        expect(retry.cwd).toBe(join(tree.path, "sub"));
        expect(history.at(-1)?.data.creatorSessionId).toBe(creator.id);
        const admin = (
          await git(tree.path, "rev-parse", "--absolute-git-dir")
        ).trimEnd();
        await writeFile(
          join(admin, "taube.json"),
          JSON.stringify({ rootSessionId: creator.id, base: "wrong" }),
        );
        await expect(
          trees.place(step, { ...retry, requestId: "d0003" }),
        ).rejects.toThrow();
      }
      return true;
    });
  });
}

test("a resumed creator cannot register against a subdirectory redirected into another tree", async () => {
  await adapter();
  const source = await dispatch(["--worktree=source"]);
  const other = await managed("other");
  const path = join(source.worktree.path, "sub");
  await rename(path, `${path}-before`);
  await symlink(join(other.path, "sub"), path, "dir");
  const records = await readdir(join(home, "sessions"));
  const error = await command(
    ["sessions", "resume", source.sessionId, "--prompt", "again"],
    false,
  );
  expect(error).toContain("cwd no longer belongs to its worktree");
  expect(await readdir(join(home, "sessions"))).toEqual(records);
});

async function terminalWorkflowTree() {
  await writeFile(
    join(sub, ".acpxrc.json"),
    JSON.stringify({
      agents: { fixture: { argv: [process.execPath, peer, "unique"] } },
    }),
  );
  await git(root, "add", "sub/.acpxrc.json");
  await git(root, "commit", "-m", "fixture adapter");
  const file = join(tmp, "workflow.json");
  await writeFile(
    file,
    JSON.stringify({ version: 1, steps: { value: { transform: "1" } } }),
  );
  const run = await command([
    "workflow",
    "run",
    file,
    "--cwd",
    sub,
    "--worktree",
    "--stub",
  ]);
  return { id: run.runId as string, path: run.worktree.path as string };
}

for (const first of ["registered", "removing"]) {
  test.skipIf(process.platform !== "linux")(
    `workflow prune races a foreign cwd-only dispatch, first ${first}`,
    async () => {
      const tree = await terminalWorkflowTree();
      const open = [
        "dispatch",
        "fixture",
        "--installed-only",
        "--dispatcher",
        "foreign",
        "--request-id",
        "opening",
        "--prompt",
        "hold-prompt",
        "--cwd",
        join(tree.path, "sub"),
        "--output",
        "json",
      ];
      const prune = [
        "sessions",
        "prune",
        "--dispatcher",
        "fixture",
        "--apply",
        "--max-bytes",
        "0",
      ];
      const admitting = first === "registered";
      const leader = barrierCli(admitting ? open : prune, first);
      let follower: ReturnType<typeof barrierCli> | undefined;
      try {
        const ready = await atBarrier(first, leader);
        follower = barrierCli(admitting ? prune : open, "waiting");
        await atBarrier("waiting", follower);
        await writeFile(`${ready}.go`, "");
        expect(await follower.exited).toBe(admitting ? 0 : 1);
        const cleanup = admitting ? follower : leader;
        const result = JSON.parse(await new Response(cleanup.stdout).text());
        expect(result.deletedRunIds ?? []).toEqual(admitting ? [] : [tree.id]);
        expect(await Bun.file(join(tree.path, ".git")).exists()).toBe(
          admitting,
        );
      } finally {
        await writeFile(join(home, `${first}.ready.go`), "");
        if (leader.exitCode === null) leader.kill("SIGINT");
        if (follower && follower.exitCode === null) follower.kill("SIGINT");
        await Promise.all([leader.exited, follower?.exited]);
      }
    },
  );
}
test.skipIf(process.platform !== "linux")(
  "workflow prune keeps dirty then advanced checkout and its run journal",
  async () => {
    const tree = await terminalWorkflowTree();
    const file = join(tree.path, "sub", "tracked");
    await writeFile(file, "owned fixture edit");
    const prune = [
      "sessions",
      "prune",
      "--dispatcher",
      "fixture",
      "--apply",
      "--max-bytes",
      "0",
    ];
    expect((await command(prune)).deletedRunIds ?? []).toEqual([]);
    await git(tree.path, "add", "sub/tracked");
    await commit(tree.path);
    expect((await command(prune)).deletedRunIds ?? []).toEqual([]);
    expect(
      await Bun.file(join(home, "workflows", tree.id, "run.json")).exists(),
    ).toBe(true);
    expect(await readFile(file, "utf8")).toBe("owned fixture edit");
  },
);
