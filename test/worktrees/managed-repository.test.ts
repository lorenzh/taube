import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { receiverHomeId } from "../../src/config/receiver-home.ts";
import {
  changes,
  git as managedGit,
  withCwdAdmission,
} from "../../src/worktree.ts";
import { type CleanupReport, pruneWorktree } from "../../src/worktree-prune.ts";
import { repositoryTransfer } from "../../src/worktrees/repository-git.ts";
import {
  createRepositoryCheckout,
  planRemoteWorktree,
  pushRepositoryResult,
  registerRepositoryOperation,
  rollbackRepositoryOperation,
} from "../../src/worktrees/repository-operation.ts";
import {
  type RepositoryState,
  repositoryId,
} from "../../src/worktrees/repository-record.ts";
import {
  directoryIdentity,
  readRepositoryState,
  repositoryInventory,
  saveRepositoryState,
  withRepositoryLock,
} from "../../src/worktrees/repository-state.ts";
import { scaled, useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

function required<T>(value: T | null | undefined): T {
  if (value == null) throw Error("Fixture value is missing.");
  return value;
}
const executable = required(Bun.which("git"));
const baseline = { ...process.env };
let dir: string;
let home: string;
let source: string;
let target: string;
let one: string;
let two: string;

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      executable,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgSign=false",
      ...args,
    ],
    { cwd },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "taube-managed-"));
  home = join(dir, "taube");
  source = join(dir, "source");
  target = join(dir, "target.git");
  Object.assign(process.env, {
    LOSOFT_TAUBE_HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  await mkdir(home, { mode: 0o700 });
  git(dir, "init", "-b", "one", source);
  await writeFile(join(source, "tracked"), "one\n");
  git(source, "add", "tracked");
  git(source, "commit", "-m", "one");
  one = git(source, "rev-parse", "HEAD");
  git(source, "switch", "-c", "two");
  await writeFile(join(source, "tracked"), "two\n");
  git(source, "commit", "-am", "two");
  two = git(source, "rev-parse", "HEAD");
  git(dir, "clone", "--bare", source, target);
});

afterEach(async () => {
  for (const key of Object.keys(process.env))
    if (!(key in baseline)) delete process.env[key];
  Object.assign(process.env, baseline);
  await rm(dir, { recursive: true, force: true });
});

async function gitWrapper(script: string) {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh
for arg do
  case "$arg" in
    fetch|push) transfer="$arg";;
    one:refs/*) ref=one;;
    two:refs/*) ref=two;;
    missing:refs/*) ref=missing;;
  esac
done
if [ -n "$transfer" ]; then
${script}
fi
exec "${executable}" "$@"
`,
    { mode: 0o700 },
  );
  process.env.PATH = `${bin}:${baseline.PATH}`;
}

async function until<T>(check: () => Promise<T | undefined>) {
  for (let i = 0; i < 250; i++) {
    const value = await check();
    if (value !== undefined) return value;
    await delay(20);
  }
  throw Error("Fixture did not reach the expected state");
}

test("parallel fetches have separate durable claims and exact bases; a failed fetch leaves its sibling alone", async () => {
  await gitWrapper(`touch "${dir}/$ref"
while [ ! -f "${dir}/release-$ref" ]; do sleep 0.02; done`);
  const first = planRemoteWorktree(target, "one", "first");
  const second = planRemoteWorktree(target, "two", "second");
  const failed = planRemoteWorktree(target, "missing", "failed").catch(
    (error: unknown) => error,
  );
  const id = repositoryId(target);
  const state = await until(async () => {
    const current = await readRepositoryState(id);
    return Object.keys(current?.claims ?? {}).length === 3
      ? current
      : undefined;
  });
  const claims = Object.values(state.claims);
  expect(new Set(claims.map(({ operationToken }) => operationToken)).size).toBe(
    3,
  );
  expect(
    claims.every(
      ({ baseOid, phase, generation }) =>
        baseOid === null &&
        phase === "preparing" &&
        generation === state.committed?.generation,
    ),
  ).toBe(true);
  for (const ref of ["one", "two", "missing"]) {
    await until(async () => stat(join(dir, ref)).catch(() => undefined));
    await writeFile(join(dir, `release-${ref}`), "");
  }
  const [a, b, error] = await Promise.all([first, second, failed]);
  expect(error).toMatchObject({ failure: { code: "repo_prepare_failed" } });
  expect([a.tree.base, b.tree.base]).toEqual([one, two]);
  expect(a.common).toBe(b.common);
  expect(a.tree.path).not.toBe(b.tree.path);
  expect(await readdir(join(a.common, "refs/taube/base"))).toHaveLength(2);
  await expect(stat(join(a.common, "FETCH_HEAD"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await createRepositoryCheckout(a.operation, a.tree);
  await createRepositoryCheckout(b.operation, b.tree);
  await rollbackRepositoryOperation(a.operation, a.tree);
  await expect(stat(a.tree.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(git(b.tree.path, "rev-parse", "HEAD")).toBe(two);
  const remaining = await readRepositoryState(id);
  expect(Object.keys(remaining?.claims ?? {})).toEqual([
    b.operation.operationId,
  ]);
  expect(remaining?.committed?.continuityToken).toBe(
    state.committed?.continuityToken,
  );
});

test("origin-less caches ignore templates, planted hooks, fsmonitor and inert origin settings through checkout, sampling and push", async () => {
  const template = join(dir, "template");
  const marker = join(dir, "executed");
  await mkdir(join(template, "hooks"), { recursive: true });
  const hook = `#!/bin/sh\ntouch '${marker}'\nexit 1\n`;
  await writeFile(join(template, "hooks/reference-transaction"), hook, {
    mode: 0o700,
  });
  const global = join(dir, "global-config");
  await writeFile(
    global,
    `[init]\n templateDir = "${template}"\n[credential]\n helper = cache\n`,
  );
  process.env.GIT_CONFIG_GLOBAL = global;
  const plan = await planRemoteWorktree(target, "two", "checkout");
  const { common, tree, operation } = plan;
  expect(git(common, "remote")).toBe("");
  expect(await repositoryInventory()).toEqual([
    {
      id: repositoryId(target),
      source: "url",
      generation: 1,
      createdAt: expect.any(String),
      url: target,
    },
  ]);
  await expect(
    stat(join(common, "hooks/reference-transaction")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const planted = join(common, "hooks");
  await mkdir(planted);
  for (const event of [
    "post-checkout",
    "reference-transaction",
    "pre-push",
    "fsmonitor",
  ])
    await writeFile(join(planted, event), hook, { mode: 0o700 });
  const decoy = join(dir, "decoy.git");
  git(dir, "init", "--bare", decoy);
  git(common, "config", "core.fsmonitor", join(planted, "fsmonitor"));
  git(common, "config", "core.hooksPath", planted);
  git(common, "config", "remote.origin.url", decoy);
  git(common, "config", "remote.origin.pushurl", decoy);
  git(common, "config", "remote.origin.mirror", "true");
  await createRepositoryCheckout(operation, tree);
  await registerRepositoryOperation(operation, tree);
  expect((await changes(tree)).exists).toBe(true);
  await pushRepositoryResult(operation, tree, new AbortController().signal);
  expect(git(target, "rev-parse", tree.branch)).toBe(two);
  expect(git(decoy, "for-each-ref")).toBe("");
  expect(git(common, "config", "remote.origin.pushurl")).toBe(decoy);
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  git(common, "config", "filter.inject.smudge", `touch ${marker}`);
  await expect(changes(tree)).rejects.toMatchObject({
    failure: { code: "repo_config_unsafe" },
  });
  await expect(
    pushRepositoryResult(operation, tree, new AbortController().signal),
  ).rejects.toMatchObject({ failure: { code: "repo_config_unsafe" } });
});

test("unsafe rewrites and remote helpers never run on fetch or push", async () => {
  const marker = join(dir, "executed");
  const plan = await planRemoteWorktree(target, "one", "checkout");
  await createRepositoryCheckout(plan.operation, plan.tree);
  await registerRepositoryOperation(plan.operation, plan.tree);
  const config = join(dir, "global-config");
  process.env.GIT_CONFIG_GLOBAL = config;
  await writeFile(
    config,
    '[url "ext::irrelevant"]\n insteadOf = scheme-that-does-not-match://\n',
  );
  expect(
    (await planRemoteWorktree(target, "one", "inert-rewrite")).tree.base,
  ).toBe(one);

  for (const kind of ["ext", "foo"]) {
    const address = `${kind}::touch ${marker}`;
    await expect(
      planRemoteWorktree(address, "one", "evil"),
    ).rejects.toMatchObject({ failure: { code: "repo_transport_denied" } });
    await writeFile(
      config,
      `[url "${address}"]\n insteadOf = ${target}\n pushInsteadOf = ${target}\n`,
    );
    await expect(
      planRemoteWorktree(target, "one", "rewritten"),
    ).rejects.toMatchObject({ failure: { code: "repo_transport_denied" } });
    await expect(
      pushRepositoryResult(
        plan.operation,
        plan.tree,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ failure: { code: "repo_transport_denied" } });
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  }
  await writeFile(
    config,
    `[url "file:///alternate"]\n pushInsteadOf = ${target}\n`,
  );
  await expect(
    pushRepositoryResult(
      plan.operation,
      plan.tree,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ failure: { code: "repo_config_unsafe" } });
});

async function seedPending(
  mode: "absent" | "uncertain" | "empty" | "temporary" | "marked" | "sentinel",
) {
  const root = join(home, "repositories");
  await mkdir(root, { mode: 0o700 });
  const id = repositoryId(target);
  const path = join(root, id);
  const operationId = randomUUID();
  const continuityToken = randomUUID();
  const generation = 9;
  if (mode !== "absent") await mkdir(path, { mode: 0o700 });
  const directory = mode === "uncertain" ? null : await directoryIdentity(path);
  const state: RepositoryState = {
    lastAllocatedGeneration: generation,
    pending: {
      id,
      source: "url",
      url: target,
      destination: target,
      createdAt: new Date().toISOString(),
      generation,
      continuityToken,
      operationId,
      path,
      cacheIdentity: {
        root: required(await directoryIdentity(root)),
        directory,
      },
    },
    claims: {},
  };
  if (mode === "temporary")
    await writeFile(
      join(path, `taube-generation.${operationId}.tmp`),
      "partial",
      { mode: 0o600 },
    );
  if (mode === "marked" || mode === "sentinel")
    await writeFile(
      join(path, "taube-generation"),
      JSON.stringify({ id, generation, continuityToken }),
      { mode: 0o600 },
    );
  if (mode === "sentinel") await writeFile(join(path, "sentinel"), "preserve");
  await saveRepositoryState(id, state);
  return { id, path, state };
}

for (const mode of [
  "absent",
  "empty",
  "temporary",
  "marked",
  "uncertain",
  "sentinel",
] as const) {
  test(`restart after creation transition ${mode}`, async () => {
    const { id, path, state } = await seedPending(mode);
    expect(await repositoryInventory()).toEqual([]);
    if (mode === "uncertain" || mode === "sentinel") {
      const before = await readdir(path);
      await gitWrapper(`touch "${dir}/transferred"`);
      await expect(
        planRemoteWorktree(target, "one", "restart"),
      ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
      expect(await readdir(path)).toEqual(before);
      expect(await readRepositoryState(id)).toEqual(state);
      await expect(stat(join(dir, "transferred"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } else {
      const plan = await planRemoteWorktree(target, "one", "restart");
      expect(plan.tree.base).toBe(one);
      expect(plan.operation.continuityToken).toBe(
        required(state.pending).continuityToken,
      );
      expect(plan.operation.generation).toBe(9);
    }
  });
}

test("a copied marker, unavailable root and independent identity mismatches keep the cache and prevent transfer", async () => {
  const plan = await planRemoteWorktree(target, "one", "checkout");
  await createRepositoryCheckout(plan.operation, plan.tree);
  const { common, tree, operation } = plan;
  const root = join(home, "repositories");
  const state = required(await readRepositoryState(operation.id));
  await gitWrapper(`touch "${dir}/transferred"`);
  for (const field of ["device", "inode"] as const) {
    for (const kind of ["root", "directory"] as const) {
      const tampered = structuredClone(state);
      required(required(tampered.committed).cacheIdentity[kind])[field] = "0";
      await saveRepositoryState(operation.id, tampered);
      await expect(
        planRemoteWorktree(target, "one", "refused"),
      ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
      expect(await repositoryInventory()).toEqual([]);
    }
  }
  await saveRepositoryState(operation.id, state);
  await rename(root, join(home, "unmounted"));
  await expect(
    planRemoteWorktree(target, "one", "refused"),
  ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
  await rename(join(home, "unmounted"), root);
  await rename(common, join(root, "original"));
  await mkdir(common);
  await cp(
    join(root, "original", "taube-generation"),
    join(common, "taube-generation"),
  );
  await writeFile(join(common, "sentinel"), "keep");
  await expect(
    planRemoteWorktree(target, "two", "refused"),
  ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
  const report: CleanupReport = {};
  expect(
    await pruneWorktree(
      tree,
      tree.rootSessionId,
      { apply: true, explicit: false },
      report,
      async () => [],
    ),
  ).toBe(true);
  expect(report.keptWorktrees).toMatchObject([{ reason: "unverified" }]);
  expect(await readFile(join(common, "sentinel"), "utf8")).toBe("keep");
  expect(await readRepositoryState(operation.id)).toEqual(state);
  await expect(stat(join(dir, "transferred"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("legacy adoption requires matching origin and unusable empty generations are replaced intact", async () => {
  const root = join(home, "repositories");
  await mkdir(root);
  const path = join(root, repositoryId(target));
  git(root, "init", "--bare", path);
  git(path, "config", "remote.origin.url", source);
  await expect(
    planRemoteWorktree(target, "one", "wrong-origin"),
  ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
  git(path, "config", "remote.origin.url", target);
  const bindingDir = join(home, "repository-delivery");
  await mkdir(bindingDir, { mode: 0o700 });
  const held = join(bindingDir, `${repositoryId("legacy custody")}.json`);
  await writeFile(
    held,
    JSON.stringify({ repositoryId: repositoryId(target) }),
    { mode: 0o600 },
  );
  const configBefore = await readFile(join(path, "config"), "utf8");
  await expect(
    planRemoteWorktree(target, "one", "conflicting-binding"),
  ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
  expect(await readFile(join(path, "config"), "utf8")).toBe(configBefore);
  await expect(stat(join(path, "taube-generation"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await rm(held);
  expect((await planRemoteWorktree(target, "one", "adopt")).tree.base).toBe(
    one,
  );
  expect((await repositoryInventory()).map(({ url }) => url)).toEqual([target]);
  const empty = await seedEmptyGeneration(source);
  const newer = await planRemoteWorktree(source, "one", "replace");
  expect(newer.operation.generation).toBe(empty.operation.generation + 1);
  expect(newer.operation.continuityToken).not.toBe(
    empty.operation.continuityToken,
  );
  await expect(
    createRepositoryCheckout(
      {
        ...newer.operation,
        generation: empty.operation.generation,
        continuityToken: empty.operation.continuityToken,
      },
      newer.tree,
    ),
  ).rejects.toMatchObject({ failure: { code: "repo_generation_changed" } });
  const [archived] = await readdir(join(root, ".quarantine"));
  expect(archived.startsWith(repositoryId(source))).toBe(true);
  expect(
    JSON.parse(
      await readFile(
        join(root, ".quarantine", archived, "taube-generation"),
        "utf8",
      ),
    ).continuityToken,
  ).toBe(empty.operation.continuityToken);
});

async function seedEmptyGeneration(url: string) {
  // A failed fetch allocates a generation without leaving objects or claims.
  await expect(
    planRemoteWorktree(url, "missing", "allocate"),
  ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
  const id = repositoryId(url);
  const { committed } = required(await readRepositoryState(id));
  await rm(join(home, "repositories", id, "HEAD"));
  return { operation: required(committed) };
}

test("managed paths and effective configuration fail closed on symlinks, partial stores and malformed config", async () => {
  const plan = await planRemoteWorktree(target, "two", "checkout");
  const config = join(plan.common, "config");
  const original = join(plan.common, "config.original");
  await gitWrapper(`touch "${dir}/transferred"`);
  await rename(config, original);
  await symlink(original, config);
  await expect(
    planRemoteWorktree(target, "one", "symlinked"),
  ).rejects.toMatchObject({ failure: { code: "repo_config_unsafe" } });
  await rm(config);
  await rename(original, config);
  const bytes = await readFile(config, "utf8");
  await writeFile(config, `${bytes}[invalid\n`);
  await expect(
    planRemoteWorktree(target, "one", "malformed"),
  ).rejects.toMatchObject({ failure: { code: "repo_config_unsafe" } });
  await writeFile(config, bytes);
  await writeFile(join(plan.common, "shallow"), `${one}\n`);
  await expect(
    planRemoteWorktree(target, "one", "shallow"),
  ).rejects.toMatchObject({ failure: { code: "repo_config_unsafe" } });
  expect(await repositoryInventory()).toEqual([]);
  await expect(stat(join(dir, "transferred"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("a Taube home under a symlinked directory prepares, samples and pushes a cache", async () => {
  const real = join(dir, "real-root");
  await mkdir(real, { mode: 0o700 });
  await symlink(real, join(dir, "linked-root"));
  process.env.LOSOFT_TAUBE_HOME = join(dir, "linked-root", "taube");
  await mkdir(join(real, "taube"), { mode: 0o700 });
  const plan = await planRemoteWorktree(target, "two", "symlinked-home");
  await createRepositoryCheckout(plan.operation, plan.tree);
  await registerRepositoryOperation(plan.operation, plan.tree);
  expect((await changes(plan.tree)).exists).toBe(true);
  await pushRepositoryResult(
    plan.operation,
    plan.tree,
    new AbortController().signal,
  );
  expect(git(target, "rev-parse", plan.tree.branch)).toBe(two);
  const second = await planRemoteWorktree(target, "one", "symlinked-rollback");
  await createRepositoryCheckout(second.operation, second.tree);
  await rollbackRepositoryOperation(second.operation, second.tree);
  await expect(stat(second.tree.path)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    git(plan.common, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
  ).toBe(plan.tree.branch);
});

test("a symlinked checkout or administrative directory stays refused", async () => {
  const plan = await planRemoteWorktree(target, "two", "linked-checkout");
  await createRepositoryCheckout(plan.operation, plan.tree);
  await registerRepositoryOperation(plan.operation, plan.tree);
  const admin = join(plan.common, "worktrees", "run-linked-checkout");
  for (const path of [plan.tree.path, admin]) {
    const aside = `${path}.aside`;
    await rename(path, aside);
    await symlink(aside, path);
    await expect(
      managedGit(plan.tree.path, "status", "--porcelain"),
    ).rejects.toMatchObject({ failure: { code: "repo_config_unsafe" } });
    await rm(path);
    await rename(aside, path);
  }
  expect(await managedGit(plan.tree.path, "status", "--porcelain")).toBe("");
});

test("an ordinary host configuration stays usable while program and hidden settings fail closed", async () => {
  const included = join(dir, "included-config");
  await writeFile(
    included,
    "[alias]\n co = checkout\n[color]\n ui = auto\n[pull]\n rebase = true\n",
  );
  const host = join(dir, "host-config");
  await writeFile(
    host,
    `[include]\n path = ${included}\n[core]\n pager = less\n excludesFile = ${join(dir, "ignore")}\n[push]\n default = simple\n[user]\n name = Host\n`,
  );
  process.env.GIT_CONFIG_GLOBAL = host;
  expect((await planRemoteWorktree(target, "two", "ordinary")).tree.base).toBe(
    two,
  );
  const marker = join(dir, "host-config-executed");
  for (const planted of [
    `[filter "inject"]\n smudge = touch ${marker}\n`,
    `[core]\n sshCommand = touch ${marker}\n`,
    `[core]\n gitProxy = touch ${marker}\n`,
  ]) {
    await writeFile(included, planted);
    await expect(
      planRemoteWorktree(target, "one", "planted"),
    ).rejects.toMatchObject({ failure: { code: "repo_config_unsafe" } });
  }
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});

test("the receiver's own SSH command reaches managed transfers", async () => {
  const script = join(dir, "operator-ssh");
  await writeFile(
    script,
    `#!/bin/sh
printf '%s\\n' "$@" >>"${dir}/operator-args"
for last do :; done
exec sh -c "$last"
`,
    { mode: 0o700 },
  );
  process.env.GIT_SSH_COMMAND = script;
  const plan = await planRemoteWorktree(
    `git@fixture:${target}`,
    "two",
    "operator-ssh",
  );
  expect(plan.tree.base).toBe(two);
  expect(await readFile(join(dir, "operator-args"), "utf8")).toContain(
    "git@fixture",
  );
});

test("private state and replay binding follow the effective receiver home without provisioning during inspection", async () => {
  expect(await repositoryInventory()).toEqual([]);
  expect(await readdir(home)).toEqual([]);
  const identity = await receiverHomeId(true);
  expect(await readdir(home)).not.toContain("repository-state");
  const first = await planRemoteWorktree(target, "one", "home-one", {
    receiver: identity,
  });
  const another = join(dir, "other-home");
  process.env.LOSOFT_TAUBE_HOME = another;
  expect(await repositoryInventory()).toEqual([]);
  await expect(
    planRemoteWorktree(target, "one", "wrong-home", { receiver: identity }),
  ).rejects.toMatchObject({ failure: { code: "receiver_home_unverified" } });
  await expect(stat(join(another, "receiver-identity"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const nextIdentity = await receiverHomeId(true);
  const second = await planRemoteWorktree(target, "two", "home-two", {
    receiver: nextIdentity,
  });
  expect(second.operation.continuityToken).not.toBe(
    first.operation.continuityToken,
  );
  await expect(
    createRepositoryCheckout(first.operation, first.tree),
  ).rejects.toMatchObject({ failure: { code: "receiver_home_unverified" } });
  expect(await readdir(join(another, "repository-locks"))).toEqual([
    repositoryId(target),
  ]);
});

test("rollback leaves changed checkout artifacts and rejects a stale operation token", async () => {
  const plan = await planRemoteWorktree(target, "one", "checkout");
  await createRepositoryCheckout(plan.operation, plan.tree);
  await writeFile(join(plan.tree.path, "keep"), "changed");
  await rollbackRepositoryOperation(plan.operation, plan.tree);
  expect(await readFile(join(plan.tree.path, "keep"), "utf8")).toBe("changed");
  const stale = { ...plan.operation, operationToken: randomUUID() };
  await expect(
    rollbackRepositoryOperation(stale, plan.tree),
  ).rejects.toMatchObject({ failure: { code: "repo_prepare_failed" } });
  expect(git(plan.common, "rev-parse", plan.tree.branch)).toBe(one);
});

test(
  "default transfer deadlines accept 15 seconds of progress and abort a 70-second silent Git",
  async () => {
    await gitWrapper(`if [ "$ref" = one ]; then
  for tick in 1 2 3 4 5; do echo progress >&2; sleep 3; done
else
  sleep 70
fi`);
    const start = performance.now();
    const silent = planRemoteWorktree(target, "two", "silent");
    const silenceCheck = silent.catch((error: unknown) => error);
    const progressing = await planRemoteWorktree(target, "one", "progress");
    expect(progressing.tree.base).toBe(one);
    expect(performance.now() - start).toBeGreaterThanOrEqual(15_000);
    expect(await silenceCheck).toMatchObject({
      failure: { code: "repo_transfer_timeout" },
    });
    expect(performance.now() - start).toBeLessThan(69_000);
    const claims = Object.values(
      required(await readRepositoryState(repositoryId(target))).claims,
    );
    expect(claims.map(({ owner }) => owner.sessionId)).toEqual(["progress"]);
  },
  scaled(78_000),
);

test("continuous progress hits the configured total cap and cancellation kills Git descendants", async () => {
  const config = join(home, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      repositoryTransfer: { idleTimeoutMs: 200, totalTimeoutMs: 600 },
    }),
  );
  await gitWrapper(`if [ "$ref" = one ]; then
  while :; do echo progress; sleep 0.04; done
else
  (sleep 1; touch "${dir}/descendant-survived") &
  touch "${dir}/descendant-started"
  wait
fi`);
  const start = performance.now();
  await expect(
    planRemoteWorktree(target, "one", "total"),
  ).rejects.toMatchObject({ failure: { code: "repo_transfer_timeout" } });
  expect(performance.now() - start).toBeGreaterThanOrEqual(600);
  await writeFile(
    config,
    JSON.stringify({
      repositoryTransfer: { idleTimeoutMs: 5000, totalTimeoutMs: 5000 },
    }),
  );
  const controller = new AbortController();
  const cancelled = planRemoteWorktree(target, "two", "cancelled", {
    signal: controller.signal,
  });
  const check = cancelled.catch((error: unknown) => error);
  await until(async () =>
    stat(join(dir, "descendant-started")).catch(() => undefined),
  );
  controller.abort();
  expect(await check).toMatchObject({ name: "AbortError" });
  await delay(1100);
  await expect(stat(join(dir, "descendant-survived"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    required(await readRepositoryState(repositoryId(target))).claims,
  ).toEqual({});
});

test("SSH fetch and push use the private username and host checks while inventory redacts it", async () => {
  const bin = join(dir, "fake-transport");
  await mkdir(bin);
  await writeFile(
    join(bin, "ssh"),
    `#!/bin/sh
printf '%s\\n' "$@" >>"${dir}/transport-args"
for last do :; done
exec sh -c "$last"
`,
    { mode: 0o700 },
  );
  process.env.PATH = `${bin}:${baseline.PATH}`;
  const url = `git@fixture:${target}`;
  const plan = await planRemoteWorktree(url, "two", "ssh-checkout");
  await createRepositoryCheckout(plan.operation, plan.tree);
  await registerRepositoryOperation(plan.operation, plan.tree);
  await pushRepositoryResult(
    plan.operation,
    plan.tree,
    new AbortController().signal,
  );
  expect(git(target, "rev-parse", plan.tree.branch)).toBe(two);
  const argumentsSeen = await readFile(join(dir, "transport-args"), "utf8");
  expect(argumentsSeen).toContain("git@fixture");
  expect(argumentsSeen).toContain("BatchMode=yes");
  expect(argumentsSeen).toContain("StrictHostKeyChecking=yes");
  expect((await repositoryInventory()).map(({ url }) => url)).toEqual([
    `fixture:${target}`,
  ]);
});

test("fetch has full history and rejects corrupted source objects with an integrity finding", async () => {
  const plan = await planRemoteWorktree(target, "two", "full-history");
  expect(git(plan.common, "rev-list", "--count", plan.tree.base)).toBe("2");
  expect(git(plan.common, "cat-file", "-t", one)).toBe("commit");
  const corrupt = git(source, "rev-parse", "two:tracked");
  const object = join(
    source,
    ".git",
    "objects",
    corrupt.slice(0, 2),
    corrupt.slice(2),
  );
  await rm(object);
  await writeFile(object, "broken");
  await expect(
    planRemoteWorktree(source, "two", "corrupt-source"),
  ).rejects.toMatchObject({
    failure: { code: "repo_prepare_failed" },
    message: expect.stringContaining("integrity"),
  });
});

test("local-source inventory has no URL or destination field", async () => {
  const plan = await planRemoteWorktree(target, "two", "url");
  const { committed } = required(await readRepositoryState(plan.operation.id));
  const id = repositoryId("local fixture");
  const root = join(home, "repositories");
  const path = join(root, id);
  git(root, "init", "--bare", path);
  const continuityToken = randomUUID();
  await writeFile(
    join(path, "taube-generation"),
    JSON.stringify({ id, generation: 1, continuityToken }),
    { mode: 0o600 },
  );
  const { createdAt } = required(committed);
  await saveRepositoryState(id, {
    lastAllocatedGeneration: 1,
    claims: {},
    committed: {
      id,
      source: "local",
      url: null,
      generation: 1,
      createdAt,
      continuityToken,
      cacheIdentity: {
        root: required(await directoryIdentity(root)),
        directory: await directoryIdentity(path),
      },
    },
  });
  const inventory = await repositoryInventory();
  expect(inventory.find((entry) => entry.id === id)).toEqual({
    id,
    source: "local",
    url: null,
    createdAt,
    generation: 1,
  });
  expect(JSON.stringify(inventory)).not.toContain("destination");
});

test("a missing host Git binary produces a structured failure", async () => {
  process.env.PATH = dir;
  await expect(
    planRemoteWorktree(target, "one", "missing-git"),
  ).rejects.toMatchObject({
    failure: { code: "git_missing", fix: null },
  });
});

test("managed dry runs leave upstream unchanged and Git bundles retain full history", async () => {
  const plan = await planRemoteWorktree(target, "two", "bundle-fixture");
  const state = required(await readRepositoryState(plan.operation.id));
  const claim = state.claims[plan.operation.operationId];
  const baseRef = required(claim.baseRef);
  const bundle = join(dir, "history.bundle");
  await managedGit(plan.common, "bundle", "create", bundle, baseRef);
  expect(
    await managedGit(plan.common, "bundle", "list-heads", bundle),
  ).toContain(two);
  const clone = join(dir, "bundle-clone");
  git(dir, "init", "--bare", clone);
  git(clone, "fetch", bundle, `${baseRef}:refs/heads/base`);
  expect(git(clone, "rev-list", "--count", "refs/heads/base")).toBe("2");
  await repositoryTransfer(plan.common, {
    kind: "push",
    destination: required(state.committed?.destination),
    refspec: `${two}:refs/heads/dry-run`,
    dryRun: true,
  });
  expect(git(target, "for-each-ref", "refs/heads/dry-run")).toBe("");
});

test("a managed admission can bind delivery under the same cache lock", async () => {
  const plan = await planRemoteWorktree(target, "one", "admission");
  await createRepositoryCheckout(plan.operation, plan.tree);
  const proof = await withCwdAdmission(plan.tree.path, (cwd) =>
    withRepositoryLock(plan.operation.id, async () => {
      expect(cwd).toBe(plan.tree.path);
      const state = required(await readRepositoryState(plan.operation.id));
      return state.committed?.continuityToken;
    }),
  );
  expect(proof).toBe(plan.operation.continuityToken);
});
