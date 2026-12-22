import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostList } from "../../src/host-status.ts";
import { planRemoteWorktree } from "../../src/worktree.ts";
import {
  deliverResult,
  pendingDelivery,
} from "../../src/worktrees/delivery.ts";
import {
  redactRepositoryUrl,
  repositoryGit,
  validateRepositoryUrl,
} from "../../src/worktrees/repository-git.ts";
import { createManaged } from "../../src/worktrees/repository-registration.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const saved = { ...process.env };
let home: string, root: string, global: string, system: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-managed-"));
  root = join(home, "repositories", "a".repeat(64));
  await mkdir(root, { recursive: true });
  global = join(home, "global");
  system = join(home, "system");
  Object.assign(process.env, {
    LOSOFT_TAUBE_HOME: home,
    GIT_CONFIG_GLOBAL: global,
    GIT_CONFIG_SYSTEM: system,
    GIT_CONFIG_NOSYSTEM: "0",
  });
});
afterEach(async () => {
  for (const key of [
    "LOSOFT_TAUBE_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "PATH",
    "TAUBE_REPO_IDLE_MS",
  ]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(home, { recursive: true, force: true });
});

const init = () => repositoryGit(root, ["init", "--bare", "--template="]);
test("check system, global and included filters before init and on every managed call", async () => {
  const included = join(home, "included");
  await writeFile(system, '[filter "fixture"]\n clean = false\n');
  await expect(init()).rejects.toThrow("repo_config_unsafe");
  await writeFile(
    system,
    "[user]\n name = Receiver\n[credential]\n helper = cache\n",
  );
  await writeFile(global, `[include]\n path = ${included}\n`);
  await writeFile(
    included,
    "[alias]\n co = checkout\n[color]\n ui = auto\n[pull]\n rebase = true\n",
  );
  await init();
  for (const [key, value] of [
    ["user.name", "Receiver"],
    ["credential.helper", "cache"],
    ["alias.co", "checkout"],
  ])
    expect((await repositoryGit(root, ["config", "--get", key])).trim()).toBe(
      value,
    );
  for (const config of [
    '[filter "fixture"]\n smudge = false\n',
    '[filter "fixture"]\n process = false\n',
    "[core]\n sshCommand = false\n",
    "[invalid",
  ]) {
    await writeFile(included, config);
    await expect(
      repositoryGit(root, ["rev-parse", "--git-dir"]),
    ).rejects.toThrow("repo_config_unsafe");
  }
});

test("managed calls disable host LFS commands without changing global preferences", async () => {
  const config =
    '[filter "lfs"]\n clean = false\n smudge = false\n process = false\n required = true\n[gpg]\n format = ssh\n[remote]\n pushDefault = origin\n';
  await writeFile(global, config);
  await init();
  for (const key of ["clean", "smudge", "process"])
    expect(
      (
        await repositoryGit(root, ["config", "--get", `filter.lfs.${key}`])
      ).trim(),
    ).toBe("");
  expect(
    (
      await repositoryGit(root, ["config", "--get", "filter.lfs.required"])
    ).trim(),
  ).toBe("false");
  expect(await readFile(global, "utf8")).toBe(config);
});

test("inspect the explicit destination for fetch, ls-remote and push rewrites", async () => {
  await init();
  const target = join(home, "source");
  await repositoryGit(home, ["init", "--bare", "--template=", target]);
  const list = () => repositoryGit(root, ["ls-remote", "--refs", "--", target]);
  await writeFile(
    global,
    `[url "ext::irrelevant"]\n insteadOf = unrelated:\n[url "file:///decoy"]\n pushInsteadOf = ${target}\n`,
  );
  expect(await list()).toBe("");
  await expect(
    repositoryGit(root, ["push", "--", target, "HEAD"]),
  ).rejects.toThrow("repo_config_unsafe");
  for (const [rewrite, code] of [
    ["file:///decoy", "repo_config_unsafe"],
    ["foo::fixture", "repo_transport_denied"],
  ]) {
    await writeFile(system, `[url "${rewrite}"]\n insteadOf = ${home}/\n`);
    await expect(list()).rejects.toThrow(code);
    await expect(
      repositoryGit(root, ["fetch", "--", target, "HEAD"]),
    ).rejects.toThrow(code);
  }
});

const token = "ghp_FIXTURE_286";
test("reject token-shaped userinfo and strip SSH usernames in both URL forms", () => {
  for (const name of [
    token,
    "github_pat_fixture",
    "glpat-fixture",
    "xoxb-fixture",
    "a".repeat(48),
    "user:secret",
    "user%40other",
  ]) {
    for (const value of [`ssh://${name}@host/path`, `${name}@host:path`]) {
      expect(() => validateRepositoryUrl(value)).toThrow(
        "repo_url_has_credentials",
      );
      expect(redactRepositoryUrl(value)).not.toContain(name);
    }
  }
  for (const url of ["git@host:repo", "ssh://deploy-bot@host:22/repo"]) {
    expect(validateRepositoryUrl(url)).toBe(url);
    expect(redactRepositoryUrl(url)).not.toContain("@");
  }
  expect(redactRepositoryUrl(`git@host:${token}@other/path`)).toBe(
    "[redacted]",
  );
});

test("passive inventory scrubs both URL fields on disk, including expired and legacy caches", async () => {
  const file = join(home, "host-status.json");
  const status = {
    repositories: [`${token}@host:repo`],
    repositoryDetails: [{ url: `ssh://${token}@host/repo` }, { url: null }],
  };
  const row = {
    observation: { name: "local", status },
    observedAt: Date.now(),
    generationAtProbe: null,
  };
  const key = JSON.stringify([4, {}]);
  await writeFile(file, JSON.stringify({ key, rows: [row] }));
  const result = await hostList({}, "passive");
  expect(result.hosts[0].status).toMatchObject({
    repositories: ["host:repo"],
    repositoryDetails: [{ url: "ssh://host/repo" }, { url: null }],
  });
  const clean = await readFile(file, "utf8");
  expect(clean).not.toContain(token);
  expect(JSON.parse(clean).rows[0].observedAt).toBe(row.observedAt);
  for (const prior of [
    { key, rows: [{ ...row, observedAt: 0 }] },
    { key: "old", rows: [row] },
    { result: { hosts: [row.observation] } },
  ]) {
    await writeFile(file, JSON.stringify(prior));
    await hostList({}, "passive");
    expect(await readFile(file, "utf8")).not.toContain(token);
  }
});

for (const code of ["repo_transfer_timeout", "repo_transport_denied"]) {
  test(`delivery retains ${code} on the pinned result`, async () => {
    const source = join(home, "source");
    await repositoryGit(home, ["init", "--template=", "-b", "main", source]);
    await repositoryGit(source, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    ]);
    const id = "test";
    const plan = await planRemoteWorktree(source, "main", id);
    await createManaged(plan);
    const delivery = pendingDelivery("url", id);
    if (code === "repo_transport_denied") {
      await writeFile(
        global,
        `[url "ext::false"]\n pushInsteadOf = ${source}\n`,
      );
    } else {
      await writeFile(
        join(home, "git"),
        `#!/bin/sh
for arg do
  if [ "$arg" = push ]; then exec sleep 5; fi
done
exec "${Bun.which("git")}" "$@"
`,
        { mode: 0o700 },
      );
      process.env.PATH = `${home}:${process.env.PATH}`;
      process.env.TAUBE_REPO_IDLE_MS = "100";
    }
    const results: (typeof delivery)[] = [];
    await deliverResult(
      id,
      { ...plan.tree, delivery },
      { partial: false, signal: new AbortController().signal },
      async (result) => results.push(result),
    );
    expect(results).toMatchObject([
      { status: "failed", errorCode: code, oid: plan.tree.base },
    ]);
  });
}

test("managed stores keep absolute links through a symlinked home", async () => {
  const link = join(home, "linked");
  await symlink(home, link, "dir");
  process.env.LOSOFT_TAUBE_HOME = link;
  await writeFile(global, "[worktree]\n useRelativePaths = true\n");
  const source = join(home, "source");
  await repositoryGit(home, ["init", "--template=", "-b", "main", source]);
  await repositoryGit(source, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  ]);
  const plan = await planRemoteWorktree(source, "main", "linked");
  await createManaged(plan);
  expect(
    (
      await repositoryGit(plan.cwd, [
        "config",
        "--get",
        "worktree.useRelativePaths",
      ])
    ).trim(),
  ).toBe("false");
});

test("explain unsupported config scope inspection on older receivers", async () => {
  await writeFile(join(home, "git"), "#!/bin/sh\nexit 129\n", { mode: 0o700 });
  process.env.PATH = `${home}:${process.env.PATH}`;
  await expect(init()).rejects.toThrow("config --show-scope");
});
