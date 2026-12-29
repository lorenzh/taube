import { expect, test } from "bun:test";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { currentOwner } from "../../src/sessions.ts";
import { repositoryId } from "../../src/worktrees/repository-owner.ts";
import {
  host,
  json,
  remoteHostCli,
  root,
} from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

const { paths, invoke, call, receiver, localConfig } = remoteHostCli();
const id = repositoryId("local-repository");
const cache = (home: string, key = id) => join(home, "repositories", key);

function execute(home: string, cmd: string[], input = "") {
  const result = Bun.spawnSync(cmd, {
    cwd: home,
    stdin: Buffer.from(input),
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LOSOFT_TAUBE_HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "a@example.test",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "a@example.test",
    },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}
function owner(home: string, body: string) {
  const source = `import * as owner from ${JSON.stringify(join(root, "src/worktrees/repository-owner.ts"))};
const id="${id}", start=(kind="transfer")=>owner.beginRepository({id,source:"local",sessionId:"example",kind});
${body}`;
  return execute(home, [process.execPath, "-e", source]);
}
function create(home: string) {
  return owner(
    home,
    "const claim=await start(); await owner.finishClaim(claim); console.log(claim.generation)",
  );
}
async function prune(apply = false, key = id, name = "local") {
  const result = await invoke([
    "repositories",
    "prune",
    "--id",
    key,
    "--host",
    name,
    "--json",
    ...(apply ? ["--apply"] : []),
  ]);
  const report = JSON.parse(result.out);
  expect(result.code, result.err + result.out).toBe(report.errorCode ? 1 : 0);
  return report;
}

test("legacy preview is read-only, apply adopts a matching cache and leaves upstream alone", async () => {
  const { home, dir } = paths;
  const upstream = join(dir, "upstream");
  execute(dir, ["git", "init", "--bare", "--template=", upstream]);
  const key = repositoryId(upstream);
  const path = cache(home, key);
  execute(home, ["git", "init", "--bare", "--template=", path]);
  execute(path, ["git", "config", "remote.origin.url", upstream]);
  const before = await readdir(home);
  expect(await prune(false, key)).toMatchObject({
    action: "would_remove",
    reasons: [],
  });
  expect(await readdir(home)).toEqual(before);
  expect(await readdir(path)).not.toContain(".taube-owner.json");
  expect((await prune(true, key)).action).toBe("removed");
  expect((await prune(true, key)).action).toBe("absent");
  expect(await readdir(upstream)).toContain("HEAD");
});

test("copied markers, symlink roots, invalid names and mismatched origins cannot authorize removal", async () => {
  const { home } = paths;
  create(home);
  const path = cache(home);
  await rename(path, `${path}-old`);
  await cp(`${path}-old`, path, { recursive: true });
  expect(await prune(true)).toMatchObject({
    reasons: ["unverified"],
    errorCode: "repo_prune_blocked",
  });
  const linked = "f".repeat(64);
  await symlink(path, cache(home, linked));
  expect((await prune(true, linked)).reasons).toEqual(["unsafe_path"]);
  expect((await prune(true, "../repositories")).reasons).toEqual([
    "unsafe_path",
  ]);
  const other = "a".repeat(64);
  execute(home, ["git", "init", "--bare", "--template=", cache(home, other)]);
  execute(cache(home, other), [
    "git",
    "config",
    "remote.origin.url",
    "https://example.test/other",
  ]);
  expect((await prune(false, other)).reasons).toEqual(["unverified"]);
  expect(await readdir(path)).toContain("HEAD");
});

test("inventory and preview do not overrule later durable preparation, transfer or delivery holds", async () => {
  const { home } = paths;
  const generation = create(home);
  expect((await prune()).action).toBe("would_remove");
  const first = await call("repositories", "list", "--json");
  expect(first.repositories[0]).toMatchObject({
    generation,
    holds: [],
    source: "local",
    url: null,
  });
  owner(
    home,
    `await start("prepare");await start();await owner.beginRepository({id,source:"local",sessionId:"example",kind:"delivery",generation:"${generation}"})`,
  );
  const path = join(home, "repository-state", `${id}.json`);
  const before = await readFile(path, "utf8");
  const inventory = await call("repositories", "list", "--json");
  expect(
    inventory.repositories[0].holds.map((h: { kind: string }) => h.kind),
  ).toEqual(["prepare", "transfer", "delivery"]);
  expect(await prune(true)).toMatchObject({
    errorCode: "repo_prune_blocked",
    reasons: ["active_session"],
  });
  expect(await readFile(path, "utf8")).toBe(before);
});

test("remote prune sees another dispatcher's active session and isolates receiver homes", async () => {
  await receiver("vm");
  await localConfig({ a: host("pi5"), b: host("vm") });
  const a = join(paths.dir, "pi5"),
    b = join(paths.dir, "vm");
  create(a);
  create(b);
  await mkdir(join(a, "sessions"));
  const session = {
    id: "remote",
    dispatcher: "other",
    status: "running",
    target: "test",
    startedAt: new Date().toISOString(),
    cwd: cache(a),
  };
  await json(join(a, "sessions", "remote.json"), {
    session,
    owner: await currentOwner(),
  });
  expect(await prune(true, id, "a")).toMatchObject({
    host: "a",
    errorCode: "repo_prune_blocked",
    reasons: ["active_session"],
  });
  expect((await prune(true, id, "b")).action).toBe("removed");
  expect(await readdir(cache(a))).toContain("HEAD");
});

test("a previous retirement cleans only its own generation after a new dispatch", async () => {
  const { home } = paths;
  const first = create(home);
  const retired = owner(
    home,
    `console.log(await owner.withRepositoryLock(id,()=>owner.retireRepository(id,"${first}")))`,
  );
  const second = create(home);
  expect(second).not.toBe(first);
  expect(await readdir(retired)).toContain("HEAD");
  expect(await prune(true)).toMatchObject({
    action: "removed",
    generation: first,
  });
  expect(await readdir(cache(home))).toContain("HEAD");
  await expect(readdir(retired)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await prune()).generation).toBe(second);
});

test("every branch and result needs delivery of its exact tip in this generation", async () => {
  const { home } = paths;
  const generation = create(home),
    path = cache(home);
  const tree = execute(path, ["git", "mktree"]);
  const oid = execute(path, ["git", "commit-tree", tree, "-m", "result"]);
  const changed = execute(path, ["git", "commit-tree", tree, "-m", "changed"]);
  const branch = "taube/run-s";
  const ref = "refs/taube/results/s";
  execute(path, ["git", "update-ref", ref, oid]);
  execute(path, ["git", "update-ref", `refs/heads/${branch}`, oid]);
  await mkdir(join(home, "sessions"));
  const worktree = {
    branch,
    path: join(path, ".worktrees", "run-s"),
    repository: { id, generation, source: "local" },
    delivery: { status: "ready", ref, oid },
  };
  const session = {
    id: "s",
    dispatcher: "other",
    status: "completed",
    target: "test",
    startedAt: new Date().toISOString(),
    cwd: worktree.path,
    worktree,
  };
  const save = () => json(join(home, "sessions", "s.json"), { session });
  await save();
  expect((await prune(true)).reasons).toContain("retained_ref");
  worktree.delivery.status = "fetched";
  worktree.repository.generation = "different";
  await save();
  expect((await prune()).reasons).toContain("retained_ref");
  worktree.repository.generation = generation;
  await save();
  execute(path, ["git", "update-ref", `refs/heads/${branch}`, changed]);
  expect((await prune(true)).reasons).toContain("retained_ref");
  execute(path, ["git", "update-ref", `refs/heads/${branch}`, oid]);
  expect((await prune()).action).toBe("would_remove");
  await mkdir(worktree.path, { recursive: true });
  await writeFile(join(worktree.path, "only-copy"), "keep");
  expect((await prune(true)).reasons).toContain("registered_worktree");
  expect(await readFile(join(worktree.path, "only-copy"), "utf8")).toBe("keep");
});
