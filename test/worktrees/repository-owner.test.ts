import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, planRemoteWorktree } from "../../src/worktree.ts";
import {
  repositoryGit,
  validateRepositoryUrl,
} from "../../src/worktrees/repository-git.ts";
import {
  beginRepository,
  finishClaim,
  hasRetirement,
  readLegacyRepository,
  readRepository,
  recoverRetirement,
  repositoryId,
  repositoryPath,
  retireRepository,
  verifyClaim,
  withRepositoryLock,
} from "../../src/worktrees/repository-owner.ts";
import {
  createManaged,
  rollbackPreparation,
} from "../../src/worktrees/repository-registration.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
let dir: string,
  url: string,
  id: string,
  path: string,
  state: string,
  marker: string;
const saved = { ...process.env };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tb-repo-"));
  process.env.LOSOFT_TAUBE_HOME = dir;
  process.env.GIT_CONFIG_GLOBAL = join(dir, "global");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  url = join(dir, "source");
  id = repositoryId(url);
  path = repositoryPath(id);
  state = join(dir, "repository-state", `${id}.json`);
  marker = join(path, ".taube-owner.json");
});
afterEach(async () => {
  for (const key of [
    "LOSOFT_TAUBE_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_TEMPLATE_DIR",
    "PATH",
  ]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(dir, { recursive: true, force: true });
});
const request = () => ({
  id,
  url,
  source: "url" as const,
  kind: "prepare" as const,
  sessionId: "initial",
});
async function initialize() {
  const claim = await beginRepository(request());
  return { claim, record: JSON.parse(await readFile(state, "utf8")) };
}
async function restart() {
  const child = Bun.spawn(
    [
      "node",
      "--input-type=module",
      "-e",
      `
 import {beginRepository} from "./src/worktrees/repository-owner.ts";
 import {taubeHome} from "./src/home.ts";
 if(taubeHome()!==${JSON.stringify(dir)})throw new Error("Missing isolated test home");
 process.stdout.write(JSON.stringify(await beginRepository(${JSON.stringify({ ...request(), sessionId: "restart" })})));
 `,
    ],
    {
      cwd: join(import.meta.dir, "../.."),
      env: { ...process.env, HOME: dir, LOSOFT_TAUBE_HOME: dir },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const code = await child.exited;
  expect(code, await new Response(child.stderr).text()).toBe(0);
  return JSON.parse(await new Response(child.stdout).text());
}
for (const phase of [
  "before-mkdir",
  "before-marker",
  "after-marker",
  "ready",
]) {
  test(`restart after external claim ${phase}`, async () => {
    const { claim, record } = await initialize();
    if (phase === "before-mkdir") {
      await rename(path, `${path}.old`);
      record.identity = "";
      record.phase = "creating";
    }
    if (phase === "before-marker") await rm(marker);
    if (phase.includes("marker")) record.phase = "marking";
    await writeFile(state, JSON.stringify(record));
    const resumed = await restart();
    expect(resumed.generation).toBe(claim.generation);
    const owned = await verifyClaim(resumed);
    expect(owned.claims).toHaveLength(phase === "ready" ? 2 : 1);
    await expect(
      verifyClaim({ ...resumed, token: crypto.randomUUID() }),
    ).rejects.toThrow("repo_config_unsafe");
  });
}
for (const phase of ["creating", "marking", "ready"]) {
  test(`replacement with copied marker blocks preparation and retirement in ${phase}`, async () => {
    const { claim, record } = await initialize();
    await rename(path, `${path}.old`);
    await cp(`${path}.old`, path, { recursive: true });
    if (phase === "creating") record.identity = "";
    await writeFile(state, JSON.stringify({ ...record, phase }));
    await writeFile(join(path, "unrelated"), "keep");
    await writeFile(join(dir, "git"), `#!/bin/sh\ntouch "${dir}/ran"\n`, {
      mode: 0o700,
    });
    process.env.PATH = `${dir}:${process.env.PATH}`;
    await expect(planRemoteWorktree(url, "main", "next")).rejects.toThrow(
      "repo_config_unsafe",
    );
    expect(await readRepository(id)).toBeUndefined();
    await expect(
      withRepositoryLock(id, () => retireRepository(id, claim.generation)),
    ).rejects.toThrow("repo_config_unsafe");
    expect(await Bun.file(join(dir, "ran")).exists()).toBe(false);
    expect(await readFile(join(path, "unrelated"), "utf8")).toBe("keep");
  });
}
test("legacy adoption requires a bare cache and the exact origin, holds prevent retirement", async () => {
  await git(dir, "init", "--bare", path);
  await git(path, "config", "remote.origin.url", `${url}/wrong`);
  expect(await readLegacyRepository(id)).toBeUndefined();
  await expect(beginRepository(request())).rejects.toThrow(
    "repo_config_unsafe",
  );
  await git(path, "config", "remote.origin.url", url);
  expect(await readLegacyRepository(id)).toBe(url);
  const claim = await beginRepository(request());
  const retire = () =>
    withRepositoryLock(id, () => retireRepository(id, claim.generation));
  await expect(retire()).rejects.toThrow("repo_config_unsafe");
  await finishClaim(claim);
  const trash = await retire();
  expect(await hasRetirement(id)).toBe(true);
  const next = await beginRepository(request());
  expect(next.generation).not.toBe(claim.generation);
  await expect(verifyClaim(claim)).rejects.toThrow("repo_config_unsafe");
  await rm(trash, { recursive: true });
  await withRepositoryLock(id, () => recoverRetirement(id));
  expect(await hasRetirement(id)).toBe(false);
  await verifyClaim(next);
});
async function source() {
  await git(dir, "init", "-b", "main", url);
  await git(url, "config", "user.name", "Fixture");
  await git(url, "config", "user.email", "fixture@example.invalid");
  await git(url, "commit", "--allow-empty", "-m", "base");
  await git(url, "branch", "first");
  await git(url, "commit", "--allow-empty", "-m", "second");
}
test("parallel requests pin independent refs; hooks, template, pushurl and fsmonitor are inert", async () => {
  await source();
  const script = join(dir, "script");
  const ran = join(dir, "ran");
  const hook = `#!/bin/sh\ntouch "${ran}"\nexit 1\n`;
  await writeFile(script, hook, { mode: 0o700 });
  const template = join(dir, "template");
  await mkdir(join(template, "hooks"), { recursive: true });
  await writeFile(join(template, "hooks/post-checkout"), hook, { mode: 0o700 });
  process.env.GIT_TEMPLATE_DIR = template;
  const { claim } = await initialize();
  await finishClaim(claim);
  expect(await Bun.file(join(path, "hooks/post-checkout")).exists()).toBe(
    false,
  );
  await mkdir(join(path, "hooks"), { recursive: true });
  for (const name of ["post-checkout", "reference-transaction", "pre-push"])
    await writeFile(join(path, "hooks", name), hook, { mode: 0o700 });
  await git(path, "config", "core.fsmonitor", script);
  await git(path, "config", "remote.origin.pushurl", join(dir, "wrong"));
  const [a, b] = await Promise.all([
    planRemoteWorktree(url, "first", "a"),
    planRemoteWorktree(url, "main", "b"),
  ]);
  expect(a.tree.base).toBe((await git(url, "rev-parse", "first")).trim());
  expect(b.tree.base).toBe((await git(url, "rev-parse", "main")).trim());
  expect(await Bun.file(join(path, "FETCH_HEAD")).exists()).toBe(false);
  await createManaged(a);
  await createManaged(b);
  await repositoryGit(a.cwd, ["push", "--", url, "HEAD:refs/heads/accepted"], {
    transfer: true,
  });
  expect((await git(url, "rev-parse", "accepted")).trim()).toBe(a.tree.base);
  await rollbackPreparation(a);
  expect(await git(path, "branch", "--list", a.tree.branch)).toBe("");
  await writeFile(join(b.cwd, "keep"), "edits");
  await expect(rollbackPreparation(b)).rejects.toThrow("repo_config_unsafe");
  expect(await readFile(join(b.cwd, "keep"), "utf8")).toBe("edits");
  expect(await Bun.file(ran).exists()).toBe(false);
  await git(path, "config", "filter.secret.clean", script);
  await expect(git(path, "status")).rejects.toThrow("repo_config_unsafe");
});
test("Git rejects remote helpers, also through insteadOf", async () => {
  await initialize();
  await writeFile(
    join(dir, "git-remote-foo"),
    `#!/bin/sh\ntouch "${dir}/ran"\n`,
    { mode: 0o700 },
  );
  process.env.PATH = `${dir}:${process.env.PATH}`;
  await writeFile(
    join(dir, "global"),
    '[url "foo::"]\n insteadOf = https://fixture.invalid/\n',
  );
  for (const command of ["push", "fetch"]) {
    for (const remote of [
      "foo::fake",
      "ext::fake",
      "https://fixture.invalid/test",
    ]) {
      await expect(
        repositoryGit(path, [command, "--", remote, "HEAD"]),
      ).rejects.toThrow("repo_transport_denied");
    }
  }
  expect(await Bun.file(join(dir, "ran")).exists()).toBe(false);
});
test("credentials and malformed transport names never reach Git", () => {
  for (const url of [
    "https://secret@fixture.invalid",
    "ssh://user:secret@fixture.invalid",
    "git@fixture.invalid:path?token=secret",
  ])
    expect(() => validateRepositoryUrl(url)).toThrow(
      "repo_url_has_credentials",
    );
  for (const url of ["-option", "abc\nxyz"])
    expect(() => validateRepositoryUrl(url)).toThrow("repo_url_invalid");
  expect(() => validateRepositoryUrl("foo::bar")).toThrow(
    "repo_transport_denied",
  );
});
test("transfer progress refreshes only the idle deadline; cancellation kills descendants", async () => {
  const fake = join(dir, "git");
  await writeFile(
    fake,
    '#!/bin/sh\ntest "$LC_ALL" = C && test "$GIT_TERMINAL_PROMPT" = 0 || exit 1\nfor i in 1 2 3 4 5; do echo progress >&2; sleep 0.1; done\n',
    { mode: 0o700 },
  );
  process.env.PATH = `${dir}:${process.env.PATH}`;
  const run = (totalMs: number, signal?: AbortSignal) =>
    repositoryGit(dir, ["fetch"], {
      transfer: true,
      idleMs: 350,
      totalMs,
      signal,
    });
  expect(await run(3000)).toBe("");
  await expect(run(200)).rejects.toThrow("repo_transfer_timeout");
  await writeFile(fake, `#!/bin/sh\n(sleep 0.6; touch "${dir}/leak") & wait\n`);
  await expect(run(3000)).rejects.toThrow("repo_transfer_timeout");
  await expect(run(3000, AbortSignal.timeout(100))).rejects.toThrow();
  await Bun.sleep(700);
  expect(await Bun.file(join(dir, "leak")).exists()).toBe(false);
});
