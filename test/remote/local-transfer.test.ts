import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  adapter,
  command,
  host,
  json,
  remoteHostCli,
} from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, invoke, call, receiver, localConfig } = remoteHostCli();
function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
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
        PATH: process.env.PATH,
        HOME: paths.dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}
async function repository(name = "Köln's local repository") {
  const src = join(paths.dir, name);
  git(paths.dir, "init", "-b", "main", src);
  await writeFile(join(src, "tracked"), "committed");
  await writeFile(join(src, "binary"), randomBytes(512 * 1024));
  await writeFile(join(src, ".gitignore"), "ignored\n");
  git(src, "add", ".");
  git(src, "commit", "-m", "unpushed");
  return src;
}
function args(src: string, name = "a") {
  return [
    "dispatch",
    "fixture",
    "--host",
    name,
    "--repo-local",
    src,
    "--prompt",
    "run",
    "--output",
    "json",
  ];
}
function fetchArgs(sessionId: string, into: string) {
  return [
    "sessions",
    "fetch",
    sessionId,
    "--host",
    "a",
    "--into",
    into,
    "--json",
  ];
}
async function setup(name = "pi5") {
  const scenario = join(paths.dir, "commit.json");
  await json(scenario, {
    sessionEntryPoint: "load",
    modernDiscovery: true,
    steps: [{ prompt: "run", git: "commit", text: "ok" }],
  });
  await receiver(name, {
    agents: { fixture: { argv: [...adapter, "--scenario", scenario] } },
  });
}
function snapshot(src: string) {
  return [
    git(src, "rev-parse", "HEAD"),
    git(src, "symbolic-ref", "HEAD"),
    git(src, "diff", "--cached"),
    git(src, "diff"),
    git(src, "status", "--porcelain"),
  ];
}
async function failure(
  argv: string[],
  code: string,
  env: NodeJS.ProcessEnv = {},
) {
  const result = await invoke(argv, env);
  expect(result.code, result.out + result.err).not.toBe(0);
  expect(result.err + result.out).toContain(code);
}

test("detached dirty checkout sends only its pinned history and fetch preserves index, branch and working files", async () => {
  await setup();
  const src = await repository();
  await writeFile(join(src, "tracked"), "stash only");
  git(src, "stash", "push", "-m", "private");
  await writeFile(join(src, "staged"), "private staged");
  git(src, "add", "staged");
  await writeFile(join(src, "tracked"), "private edit");
  await writeFile(join(src, "untracked"), "private");
  await writeFile(join(src, "ignored"), "private");
  const before = snapshot(src);
  const prompt = join(paths.dir, "prompt file");
  await writeFile(prompt, "run");
  const receipt = await invoke([
    ...args(src).slice(0, 6),
    "--prompt-file",
    prompt,
    "--detach",
  ]);
  expect(receipt.code, receipt.err).toBe(0);
  expect(receipt.err).toContain(before[0]);
  const { sessionId } = JSON.parse(receipt.out);
  const {
    sessions: [record],
  } = await call("sessions", "wait", sessionId, "--host", "a");
  const { worktree: tree } = record;
  expect(record.status).toBe("completed");
  expect(tree).toMatchObject({
    base: before[0],
    repository: { source: "local", sourceDirty: true, url: null },
    delivery: { mode: "host", status: "ready" },
  });
  expect(git(tree.path, "remote")).toBe("");
  expect(git(tree.path, "rev-parse", "HEAD^")).toBe(before[0]);
  expect(git(tree.path, "stash", "list")).toBe("");
  expect(await readFile(join(tree.path, "tracked"), "utf8")).toBe("committed");
  expect(await readFile(join(tree.path, "binary"))).toEqual(
    await readFile(join(src, "binary")),
  );
  for (const file of ["staged", "untracked", "ignored"])
    expect(await readdir(tree.path)).not.toContain(file);
  const localRef = `refs/taube/results/${sessionId}`;
  expect(git(src, "for-each-ref", localRef)).toBe("");
  const fetch = fetchArgs(sessionId, src);
  const wrong = await repository("other");
  await failure(fetchArgs(sessionId, wrong), "repo_wrong_destination");
  git(src, "update-ref", localRef, before[0]);
  await failure(fetch, "repo_result_ref_conflict");
  expect(git(src, "rev-parse", localRef)).toBe(before[0]);
  git(src, "update-ref", "-d", localRef);
  const fetched = await call(...fetch);
  expect(fetched).toMatchObject({
    host: "a",
    sessionId,
    localRef,
    oid: tree.delivery.oid,
  });
  expect(await call(...fetch)).toEqual(fetched);
  expect(git(src, "show", `${localRef}:tracked`)).toBe("committed");
  expect(snapshot(src)).toEqual(before);
});

// A configured command can select its own receiver home. Instrument that
// exact boundary so delivery faults cannot affect a different SSH call.
async function wrapper() {
  const file = join(paths.dir, "receiver-wrapper.cjs");
  await writeFile(
    file,
    `
const fs=require("node:fs"),{spawnSync}=require("node:child_process");
const [home,...args]=process.argv.slice(2);
process.env.LOSOFT_TAUBE_HOME=home;
const op=args[0]==="_repo-local"&&args[1];
const upload=op==="upload",download=op==="download";
const input=upload?fs.readFileSync(0):undefined;
if(upload)fs.appendFileSync(home+"/sizes",input.length+"\\n");
const cut=op===process.env.TRUNCATE_TRANSFER;
if(cut && op==="ack")process.exit(255);
const child=spawnSync("node",[${JSON.stringify(command[1])},...args],{
stdio:[upload?"pipe":"inherit",download?"pipe":"inherit","inherit"],
input:cut&&upload?input.subarray(0,12):input,maxBuffer:8*1024*1024});
if(download)fs.writeFileSync(1,cut?child.stdout.subarray(0,12):child.stdout);
process.exit(child.status??1);`,
  );
  const config = (name: string) => ({
    ...host("pi5"),
    command: ["node", file, join(paths.dir, name)],
  });
  await setup("first");
  await setup("second");
  await localConfig({ a: config("first"), b: config("second") });
  return file;
}
async function uploads() {
  const text = await readFile(join(paths.dir, "first", "sizes"), "utf8");
  return text.trim().split("\n").map(Number);
}

test("incremental uploads use only the configured command and isolate two homes on one SSH target", async () => {
  const file = await wrapper(),
    src = await repository();
  const first = await call(...args(src));
  git(src, "commit", "--allow-empty", "-m", "next");
  const next = await call(...args(src));
  expect(first.worktree.repository.id).toBe(next.worktree.repository.id);
  const [full, incremental] = await uploads();
  expect(full).toBeGreaterThan(512 * 1024);
  expect(incremental).toBeGreaterThan(0);
  expect(incremental).toBeLessThan(full);
  const second = await call(...args(src, "b"));
  expect(first.worktree.path.startsWith(`${join(paths.dir, "first")}/`)).toBe(
    true,
  );
  expect(second.worktree.path.startsWith(`${join(paths.dir, "second")}/`)).toBe(
    true,
  );
  expect(second.worktree.repository.generation).not.toBe(
    first.worktree.repository.generation,
  );
  const log = await readFile(join(paths.dir, "calls"), "utf8");
  for (const line of log.trim().split("\n")) {
    const command = JSON.parse(line).at(-1);
    if (command.includes("_repo-local") || command.includes("'dispatch'"))
      expect(command).toContain(file);
  }
});

test("truncated uploads and downloads can be retried without losing the pinned result", async () => {
  await wrapper();
  const src = await repository();
  const request = [...args(src), "--request-id", "retry"];
  await failure(request, "repo_transfer_incomplete", {
    TRUNCATE_TRANSFER: "upload",
  });
  const first = await call(...request);
  const fetch = fetchArgs(first.sessionId, src);
  await failure(fetch, "repo_transfer_incomplete", {
    TRUNCATE_TRANSFER: "download",
  });
  expect(git(src, "for-each-ref", first.worktree.delivery.ref)).toBe("");
  expect(
    git(first.worktree.path, "rev-parse", first.worktree.delivery.ref),
  ).toBe(first.worktree.delivery.oid);
  await failure(fetch, "repo_transfer_incomplete", {
    TRUNCATE_TRANSFER: "ack",
  });
  expect(git(src, "rev-parse", first.worktree.delivery.ref)).toBe(
    first.worktree.delivery.oid,
  );
  expect((await call(...fetch)).oid).toBe(first.worktree.delivery.oid);
  const updated = await call(
    "sessions",
    "wait",
    first.sessionId,
    "--host",
    "a",
  );
  expect(updated.sessions[0].worktree.delivery.status).toBe("fetched");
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
  expect(second.worktree.delivery.ref).not.toBe(first.worktree.delivery.ref);
  expect((await call(...fetchArgs(second.sessionId, src))).oid).not.toBe(
    first.worktree.delivery.oid,
  );
  expect(git(src, "rev-parse", first.worktree.delivery.ref)).toBe(
    first.worktree.delivery.oid,
  );
});

test("concurrent uploads and a lost receipt converge on a single authorized dispatch", async () => {
  await wrapper();
  const src = await repository();
  const request = [...args(src), "--detach", "--request-id", "winner"];
  const [first, second] = await Promise.all([
    call(...request),
    call(...request),
  ]);
  expect(first.sessionId).toBe(second.sessionId);
  await call("sessions", "wait", first.sessionId, "--host", "a");
  const lost = [...args(src), "--detach", "--request-id", "lost"];
  expect((await invoke(lost, { FAKE_DROP_RECEIPT: "1" })).code).not.toBe(0);
  const previous = await uploads();
  const replay = await call(...lost);
  expect(await uploads()).toEqual(previous);
  const { sessions } = await call(
    "sessions",
    "wait",
    replay.sessionId,
    "--host",
    "a",
  );
  expect(sessions[0].status).toBe("completed");
  expect(
    await readdir(
      join(
        paths.dir,
        "first",
        "repositories",
        sessions[0].worktree.repository.id,
        ".worktrees",
      ),
    ),
  ).toHaveLength(2);
  git(src, "commit", "--allow-empty", "-m", "different request fingerprint");
  expect((await invoke(lost)).code).not.toBe(0);
});

test("two caller homes with identically named projects transfer concurrently", async () => {
  await setup();
  const project = await repository("one/project");
  const other = await repository("two/project");
  const home = join(paths.dir, "other client");
  await mkdir(home);
  await cp(join(paths.home, "config.json"), join(home, "config.json"));
  const results = await Promise.all([
    invoke(args(project)),
    invoke(args(other), {
      LOSOFT_TAUBE_HOME: home,
      TAUBE_DISPATCHER: "second",
    }),
  ]);
  for (const [i, result] of results.entries()) {
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out).worktree.base).toBe(
      git([project, other][i], "rev-parse", "HEAD"),
    );
  }
});

test("incomplete histories, missing refs, mixed sources and old hosts fail before upload", async () => {
  const src = await repository();
  const clone = join(paths.dir, "shallow");
  git(paths.dir, "clone", "--depth=1", pathToFileURL(src).href, clone);
  await failure(args(clone), "repo_source_incomplete");
  await failure([...args(src), "--ref", "missing"], "repo_local_ref_missing");
  for (const extra of [
    ["--cwd", src],
    ["--repo", src],
    ["--worktree", "foo"],
    ["--worktree-base", "HEAD"],
  ])
    expect((await invoke([...args(src), ...extra])).code).not.toBe(0);
  const old = await call("host-info", "--json");
  old.taubeVersion = "0.7.9";
  delete old.repoLocal;
  const script = join(paths.dir, "old-cli.cjs");
  await writeFile(
    script,
    `console.log(JSON.stringify(${JSON.stringify(old)}));`,
  );
  await localConfig({ a: { ...host("pi5"), command: ["node", script] } });
  await failure(args(src), "host_too_old");
  expect(await readFile(join(paths.dir, "calls"), "utf8")).not.toContain(
    "'_repo-local' 'upload'",
  );
});
