import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  lstat,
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
import type { SessionRecord } from "../src/contract.ts";
import { currentOwner, sessionRecordName } from "../src/sessions.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const node = Bun.which("node") ?? "node";
const age = ["--older-than", "30d"];
let root: string;
let home: string;
let sessions: string;
let turns: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "taube-prune-"));
  home = join(root, "store");
  sessions = join(home, "sessions");
  turns = join(home, "turns");
  project = join(root, "project");
  for (const dir of [sessions, turns, project])
    await mkdir(dir, { recursive: true, mode: 0o700 });
});
afterEach(() => rm(root, { recursive: true, force: true }));

function spawn(args: string[], dispatcher = "mine") {
  return Bun.spawn([node, ...args], {
    env: {
      ...process.env,
      HOME: root,
      LOSOFT_TAUBE_HOME: home,
      TAUBE_DISPATCHER: dispatcher,
      CODEX_THREAD_ID: "",
      CLAUDE_CODE_SESSION_ID: "",
      NODE_NO_WARNINGS: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: scaled(10_000),
  });
}
async function run(args: string[], dispatcher?: string, preload?: string) {
  return sessionsCli(["prune", ...args], dispatcher, preload);
}

async function sessionsCli(
  args: string[],
  dispatcher?: string,
  preload?: string,
) {
  const options = preload
    ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`]
    : [];
  const child = spawn([...options, cli, "sessions", ...args], dispatcher);
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

async function seed(changes: Partial<SessionRecord> = {}) {
  const session = {
    id: randomUUID(),
    dispatcher: "mine",
    status: "completed",
    exitCode: 0,
    startedAt: "2001-01-01T00:00:00.000Z",
    finishedAt: "2001-02-01T00:00:00.000Z",
    cwd: project,
    target: "codex",
    acpSessionId: null,
    ...changes,
  };
  const path = join(sessions, sessionRecordName(session));
  const journal = join(turns, `${session.id}.ndjson`);
  await writeFile(
    path,
    JSON.stringify({ owner: { pid: process.pid, identity: null }, session }),
  );
  await writeFile(journal, "private transcript");
  return { id: session.id, path, journal };
}

test("preview and apply use recorded finish time and dispatcher scope, including legacy records without journals", async () => {
  const old = await seed();
  const named = await seed({
    status: "failed",
    exitCode: 1,
    requestId: "../../a/name",
  });
  const interrupted = await seed({ status: "interrupted", exitCode: 130 });
  await rm(interrupted.journal);
  const foreign = await seed({ dispatcher: "foreign" });
  const unowned = await seed({ dispatcher: null });
  const kept = [foreign, unowned];
  for (const changes of [
    { status: "running" as const },
    { status: "interrupted" as const, finishedAt: null },
    { status: "unknown" as SessionRecord["status"] },
    { finishedAt: new Date().toISOString() },
    { finishedAt: "2001-02-30T00:00:00.000Z" },
    { finishedAt: "yesterday" },
    { finishedAt: "2000-01-01T00:00:00.000Z" },
    { exitCode: null },
  ])
    kept.push(await seed(changes));

  const ids = [old.id, named.id, interrupted.id].sort();
  const report = {
    mode: "preview",
    selectedIds: ids,
    selectedCount: 3,
    deletedCount: 0,
    failedIds: [],
  };
  const before = await readdir(sessions);
  const workspaceFile = join(project, old.id);
  await writeFile(workspaceFile, "project content");
  for (const scope of [[], ["--mine"]]) {
    const preview = await run([...age, ...scope]);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.out)).toEqual(report);
  }
  expect(await readdir(sessions)).toEqual(before);
  expect(await readFile(named.journal, "utf8")).toBe("private transcript");
  expect(
    JSON.parse((await run([...age, "--dispatcher", "foreign"])).out)
      .selectedIds,
  ).toEqual([foreign.id]);
  expect(JSON.parse((await run([...age, "--all"])).out).selectedIds).toEqual(
    [...ids, foreign.id, unowned.id].sort(),
  );
  const applied = await run([...age, "--apply"]);
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.out)).toEqual({
    ...report,
    mode: "applied",
    deletedCount: 3,
  });
  for (const item of [old, named, interrupted]) {
    expect(await Bun.file(item.path).exists()).toBe(false);
    expect(await Bun.file(item.journal).exists()).toBe(false);
  }
  for (const item of kept) {
    expect(await Bun.file(item.path).exists()).toBe(true);
    expect(await Bun.file(item.journal).exists()).toBe(true);
  }
  expect(await readFile(workspaceFile, "utf8")).toBe("project content");
  expect(JSON.parse((await run([...age, "--apply"])).out).selectedCount).toBe(
    0,
  );
});

test("the cutoff is strict to the millisecond", async () => {
  const before = await seed({ finishedAt: "2001-02-01T23:59:59.999Z" });
  await seed({ finishedAt: "2001-02-02T00:00:00.000Z" });
  const preview = await run(
    age,
    "mine",
    'Date.now = () => Date.parse("2001-03-04T00:00:00.000Z");',
  );
  expect(JSON.parse(preview.out).selectedIds).toEqual([before.id]);
});

test(
  "prune rejects missing or ambiguous scope and invalid ages before modifying the store",
  async () => {
    const old = await seed();
    const cases = [
      [],
      ["--older-than", "0d"],
      ["--older-than", "-1d"],
      ["--older-than", "1.5d"],
      ["--older-than", "99999999999999999999999d"],
      ["--older-than", "30"],
      [...age, "--mine", "--all"],
      [...age, "--mine", "--dispatcher", "x"],
      [...age, "--dispatcher", "x", "--dispatcher", "y"],
      [...age, "--older-than", "1d"],
      [...age, "--all", "--dispatcher", "x"],
      [...age, "--dispatcher", " "],
      [...age, "unexpected"],
      [...age, "--status", "completed"],
    ];
    const invalid = await Promise.all(
      cases.map((args) => run([...args, "--apply"])),
    );
    invalid.push(await run([...age, "--apply"], ""));
    for (const result of invalid) {
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
    }
    expect(await Bun.file(old.path).exists()).toBe(true);
    expect((await run(["--help"])).out).toContain(
      "sessions prune --older-than 30d",
    );
  },
  scaled(20_000),
);

test("only exact record filenames may select a unique journal UUID", async () => {
  const live = await seed({
    dispatcher: "foreign",
    status: "running",
    finishedAt: null,
    exitCode: null,
  });
  const impostor = await seed({ requestId: "forged" });
  const traversal = await seed({ requestId: "invalid-id" });
  const wrongHash = await seed({ requestId: "wrong-name" });
  const alias = await seed();
  const incomplete = await seed();
  const stored = JSON.parse(await readFile(incomplete.path, "utf8"));
  delete stored.owner;
  await writeFile(incomplete.path, JSON.stringify(stored));
  const projectFile = join(project, "target.ndjson");
  await writeFile(projectFile, "project");
  for (const [path, id] of [
    [impostor.path, live.id],
    [traversal.path, "../../project/target"],
  ]) {
    const stored = JSON.parse(await readFile(path, "utf8"));
    stored.session.id = id;
    await writeFile(path, JSON.stringify(stored));
  }
  const fake = join(sessions, `request-${"0".repeat(64)}.json`);
  await rename(wrongHash.path, fake);
  const target = join(project, "record.json");
  await rename(alias.path, target);
  await symlink(target, alias.path);
  await writeFile(join(sessions, `${randomUUID()}.json`), "not json");
  const extra = await seed();
  await rename(extra.path, join(sessions, "other.json"));
  const before = await readdir(sessions);
  const res = await run([...age, "--apply"]);
  expect(res.code).toBe(0);
  expect(JSON.parse(res.out).selectedCount).toBe(0);
  expect(await readdir(sessions)).toEqual(before);
  expect(await readFile(projectFile, "utf8")).toBe("project");
  expect(await readFile(live.journal, "utf8")).toBe("private transcript");
  expect((await lstat(alias.path)).isSymbolicLink()).toBe(true);
});

test("an unsafe journal preserves the claim, reports partial failure, and can be retried", async () => {
  const bad = await seed({ requestId: "retry" });
  const good = await seed();
  const outside = join(project, "important");
  await writeFile(outside, "keep");
  await rm(bad.journal);
  await symlink(outside, bad.journal);
  const partial = await run([...age, "--apply"]);
  expect(partial.code).toBe(1);
  expect(JSON.parse(partial.out)).toEqual({
    mode: "applied",
    selectedIds: [bad.id, good.id].sort(),
    selectedCount: 2,
    deletedCount: 1,
    failedIds: [bad.id],
  });
  expect(await Bun.file(bad.path).exists()).toBe(true);
  expect((await lstat(bad.journal)).isSymbolicLink()).toBe(true);
  expect(await readFile(outside, "utf8")).toBe("keep");
  await rm(bad.journal);
  await rm(turns, { recursive: true });
  await symlink(project, turns, "dir");
  const sentinel = join(project, `${bad.id}.ndjson`);
  await writeFile(sentinel, "keep");
  expect((await run([...age, "--apply"])).code).toBe(1);
  expect(await readFile(sentinel, "utf8")).toBe("keep");
  await rm(turns);
  const retry = await run([...age, "--apply"]);
  expect(retry.code).toBe(0);
  expect(JSON.parse(retry.out).deletedCount).toBe(1);
});

test("symlinked session and home directories are refused and a missing store stays absent", async () => {
  const old = await seed();
  await rename(sessions, join(project, "sessions"));
  await symlink(join(project, "sessions"), sessions, "dir");
  expect((await run([...age, "--apply"])).code).toBe(1);
  await rm(sessions);
  await rename(home, join(root, "original"));
  await symlink(project, home, "dir");
  expect((await run([...age, "--apply"])).code).toBe(1);
  expect(await readdir(join(project, "sessions"))).toEqual([`${old.id}.json`]);
  await rm(home);
  expect(JSON.parse((await run([...age, "--apply"])).out).selectedCount).toBe(
    0,
  );
  expect((await readdir(root)).sort()).toEqual(["original", "project"]);
});

test.skipIf(process.platform === "win32")(
  "directory replacement cannot redirect an in-flight unlink",
  async () => {
    const old = await seed();
    for (const dir of ["sessions", "turns"]) await mkdir(join(project, dir));
    const record = join(project, "sessions", `${old.id}.json`);
    const transcript = join(project, "turns", `${old.id}.ndjson`);
    for (const file of [record, transcript]) await writeFile(file, "keep");
    const res = await run(
      [...age, "--apply"],
      "mine",
      `
    import fs from "node:fs";
    import {join} from "node:path";
    import {syncBuiltinESMExports} from "node:module";
    const unlink = fs.unlinkSync;
    fs.unlinkSync = path => {
      if (path.endsWith(".ndjson")) {
        for (const dir of ["sessions", "turns"]) {
          const original = join(process.env.LOSOFT_TAUBE_HOME, dir);
          fs.renameSync(original, original + ".moved");
          fs.symlinkSync(join(process.env.HOME, "project", dir), original);
        }
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
  `,
    );
    expect(res.code).toBe(1);
    expect(JSON.parse(res.out).failedIds).toEqual([old.id]);
    for (const file of [record, transcript])
      expect(await readFile(file, "utf8")).toBe("keep");
  },
);

test(
  "a killed pruner releases its lock and concurrent retries preserve a reused name",
  async () => {
    const old = await seed({ requestId: "reuse" });
    // Stop exactly between the two unlinks. The process leaves its marker and
    // named record behind, reproducing an interrupted apply on real files.
    const interrupted = await run(
      [...age, "--apply"],
      "mine",
      `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const unlink = fs.unlinkSync;
    fs.unlinkSync = path => {
      unlink(path);
      if (path.endsWith(".ndjson")) process.exit(23);
    };
    syncBuiltinESMExports();
  `,
    );
    expect(interrupted.code).toBe(23);
    expect(await Bun.file(old.path).exists()).toBe(true);
    expect(await Bun.file(old.journal).exists()).toBe(false);
    const replacement = spawn([
      "--input-type=module",
      "-e",
      `
    import { startSession } from "./src/sessions.ts";
    import {setTimeout as delay} from "node:timers/promises";
    for (;;) {
      try {
        const handle = await startSession("grok", ".", "mine", undefined, {requestId: "reuse"});
        console.log(handle.id);
        const { access } = await import("node:fs/promises");
        while (!(await access(process.env.HOME + "/done").then(() => true, () => false))) await delay(10);
        break;
      } catch (error) {
        if (!error.message.includes("already exists")) throw error;
        await delay(1);
      }
    }
  `,
    ]);
    const reports = await Promise.all(
      Array.from({ length: 5 }, () => run([...age, "--apply"])),
    );
    await writeFile(join(root, "done"), "");
    expect(await replacement.exited).toBe(0);
    const id = (await new Response(replacement.stdout).text()).trim();
    expect(id).not.toBe(old.id);
    expect(reports.map((r) => r.code)).toEqual([0, 0, 0, 0, 0]);
    expect(reports.flatMap((r) => JSON.parse(r.out).selectedIds)).toEqual([
      old.id,
    ]);
    expect(JSON.parse(await readFile(old.path, "utf8")).session).toMatchObject({
      id,
      requestId: "reuse",
      status: "running",
    });
    expect(await readdir(sessions)).toEqual([
      sessionRecordName({ id, dispatcher: "mine", requestId: "reuse" }),
    ]);
  },
  scaled(15_000),
);

async function runningRecord(marked: boolean) {
  const item = await seed({
    status: "running",
    requestId: "reused",
    exitCode: null,
    finishedAt: null,
    permissionPending: true,
  });
  const record = JSON.parse(await readFile(item.path, "utf8"));
  const lease = join(home, "leases", item.id);
  if (marked) {
    record.owner.lease = true;
    await mkdir(join(home, "leases"), { recursive: true, mode: 0o700 });
    await writeFile(lease, "");
    const old = new Date("2001-02-01T00:00:00.000Z");
    await utimes(lease, old, old);
    await writeFile(item.path, JSON.stringify(record));
  }
  return { ...item, lease, record };
}

test("stop and repeated stop acknowledge an orphan without a channel", async () => {
  const item = await runningRecord(true);
  for (let i = 0; i < 2; i++) {
    const stopped = await sessionsCli(["stop", item.id]);
    expect(stopped.code).toBe(0);
    expect(JSON.parse(stopped.out)).toEqual({
      sessionId: item.id,
      status: "interrupted",
    });
    expect(
      JSON.parse(await readFile(item.path, "utf8")).session.failure,
    ).toEqual({ code: "owner_lost" });
  }
});

test("watch persists the owner_lost status event", async () => {
  const item = await runningRecord(true);
  const event = await sessionsCli(["watch", "--id", item.id, "--once"]);
  expect(event.code).toBe(0);
  expect(JSON.parse(event.out)).toMatchObject({
    type: "status",
    session: {
      id: item.id,
      status: "interrupted",
      failure: { code: "owner_lost" },
    },
  });
  expect(JSON.parse(await readFile(item.path, "utf8")).session.status).toBe(
    "interrupted",
  );
});

test("prune persists stale orphans and removes their lease and lock on apply", async () => {
  const item = await runningRecord(true);
  const preview = await run(age);
  expect(JSON.parse(preview.out).selectedIds).toEqual([item.id]);
  expect(JSON.parse(await readFile(item.path, "utf8")).session.status).toBe(
    "interrupted",
  );
  expect(await Bun.file(`${item.lease}.lock`).exists()).toBe(true);
  const applied = await run([...age, "--apply"]);
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.out).deletedCount).toBe(1);
  for (const path of [item.path, item.lease, `${item.lease}.lock`])
    expect(await Bun.file(path).exists()).toBe(false);
});

test("force closes a legacy session only when its channel is unreachable", async () => {
  const item = await runningRecord(false);
  const stop = ["stop", item.id];
  expect((await sessionsCli(stop)).code).toBe(1);
  expect(JSON.parse(await readFile(item.path, "utf8"))).toEqual(item.record);
  const stopped = await sessionsCli([...stop, "--force"]);
  expect(stopped.code).toBe(0);
  expect(JSON.parse(stopped.out)).toEqual({
    sessionId: item.id,
    status: "interrupted",
  });
  expect(JSON.parse(await readFile(item.path, "utf8")).session.failure).toEqual(
    { code: "owner_lost" },
  );
});

// Interpose at BEGIN IMMEDIATE, after selection and before the locked re-read.
function replaceAtLock(path: string, record: unknown) {
  return `
    import {DatabaseSync} from "node:sqlite";
    import {writeFileSync} from "node:fs";
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      if (/BEGIN IMMEDIATE/i.test(sql)) {
        DatabaseSync.prototype.exec = exec;
        writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(JSON.stringify(record))});
      }
      return exec.call(this, sql);
    };
  `;
}

test.each(["completed", "replaced"])(
  "delayed stop --force preserves a %s record",
  async (change) => {
    const item = await runningRecord(false);
    const replacement = structuredClone(item.record);
    if (change === "completed")
      Object.assign(replacement.session, {
        status: "completed",
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      });
    else replacement.session.id = randomUUID();
    await sessionsCli(
      ["stop", item.id, "--force"],
      "mine",
      replaceAtLock(item.path, replacement),
    );
    expect(JSON.parse(await readFile(item.path, "utf8"))).toEqual(replacement);
  },
);

test("prune skips a replacement session at the selected request path", async () => {
  const item = await seed({ requestId: "reuse" });
  const replacement = JSON.parse(await readFile(item.path, "utf8"));
  replacement.session.id = randomUUID();
  const result = await run(
    [...age, "--apply"],
    "mine",
    replaceAtLock(item.path, replacement),
  );
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({
    selectedIds: [item.id],
    deletedCount: 0,
    failedIds: [],
  });
  expect(JSON.parse(await readFile(item.path, "utf8"))).toEqual(replacement);
  expect(await Bun.file(item.journal).exists()).toBe(true);
});

// Markers carry the same owner fields as the pruner's own marker.
async function pruneMarker(
  owner: string | Awaited<ReturnType<typeof currentOwner>>,
) {
  const encoded = Buffer.from(
    typeof owner === "string"
      ? owner
      : JSON.stringify({
          pid: owner.pid,
          identity: owner.identity,
          pidNamespace: owner.pidNamespace,
          timeNamespace: owner.timeNamespace,
        }),
  ).toString("base64url");
  const marker = join(sessions, `.prune.${encoded}.${randomUUID()}`);
  await writeFile(marker, "");
  return marker;
}

test(
  "a live or unidentifiable pruner marker makes apply give up without deleting",
  async () => {
    const old = await seed();
    for (const owner of [await currentOwner(), "not json"]) {
      const marker = await pruneMarker(owner);
      const result = await run([...age, "--apply"]);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        "Another session prune is active. Retry after it finishes.",
      );
      expect(await Bun.file(marker).exists()).toBe(true);
      expect(await Bun.file(old.path).exists()).toBe(true);
      await rm(marker);
    }
  },
  scaled(15_000),
);

test.skipIf(process.platform !== "linux")(
  "a dead pruner's marker is removed and apply proceeds",
  async () => {
    const owner = await currentOwner();
    if (!owner.identity || !owner.timeNamespace) return;
    const [boot, start] = owner.identity.split(":");
    const marker = await pruneMarker({
      ...owner,
      identity: `${boot}:${Number(start) + 1}`,
    });
    const old = await seed();
    const result = await run([...age, "--apply"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      selectedIds: [old.id],
      deletedCount: 1,
    });
    expect(await Bun.file(marker).exists()).toBe(false);
  },
);

test("managed caller stores refuse symlinks and retry interrupted cleanup", async () => {
  const { id, path, journal } = await seed();
  const attachments = join(sessions, id, "attachments");
  const submissions = join(sessions, id, "submissions");
  const briefs = join(home, "briefs");
  const staged = join(home, "submissions", id, randomUUID());
  const managed = join(home, "attachments", id);
  for (const dir of [attachments, submissions, briefs, staged, managed])
    await mkdir(dir, { recursive: true });
  const expected = join(attachments, "a".repeat(64));
  const unsafe = join(attachments, "b".repeat(64));
  const untouched = join(project, "outside.txt");
  await writeFile(untouched, "keep");
  await writeFile(expected, "old attachment");
  await writeFile(join(submissions, randomUUID()), "orphaned submission");
  await writeFile(join(briefs, id), "old brief");
  await writeFile(join(staged, "manifest.json"), "{}");
  await writeFile(join(staged, "d".repeat(64)), "staged");
  await writeFile(join(managed, "d".repeat(64)), "managed");
  await symlink(untouched, unsafe);
  expect((await run(age)).code).toBe(0);
  expect(await readFile(expected, "utf8")).toBe("old attachment");
  const first = await run([...age, "--apply"]);
  expect(first.code).toBe(1);
  expect(JSON.parse(first.out).failedIds).toEqual([id]);
  expect(await readFile(untouched, "utf8")).toBe("keep");
  expect(await Bun.file(path).exists()).toBe(true);
  expect(await Bun.file(journal).exists()).toBe(true);
  await rm(unsafe);
  expect((await run([...age, "--apply"])).code).toBe(0);
  expect(await readdir(sessions)).toEqual([]);
  expect(await readdir(briefs)).toEqual([]);
  expect(await readdir(join(home, "submissions"))).toEqual([]);
  expect(await readdir(join(home, "attachments"))).toEqual([]);
});

test("recordless age cleanup needs all scope and preserves journal, lease and named claims", async () => {
  const orphan = randomUUID();
  const leased = randomUUID();
  const journalled = randomUUID();
  const retained = await seed({
    requestId: "foreign",
    dispatcher: "other",
    finishedAt: new Date().toISOString(),
  });
  const fixtures = [orphan, leased, journalled, retained.id];
  for (const id of fixtures) {
    const dir = join(home, "attachments", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a".repeat(64)), "payload");
    await utimes(dir, 1, 1);
  }
  await mkdir(join(home, "leases"));
  await writeFile(join(home, "leases", leased), "");
  await writeFile(join(turns, `${journalled}.ndjson`), "");
  expect(
    JSON.parse((await run([...age, "--apply"])).out).removedRecordlessStoreIds,
  ).toBeUndefined();
  const preview = await run([...age, "--all"]);
  expect(JSON.parse(preview.out).selectedRecordlessStoreIds).toEqual([orphan]);
  expect(await readdir(join(home, "attachments", orphan))).toHaveLength(1);
  const applied = await run([...age, "--all", "--apply"]);
  expect(applied.code, applied.err).toBe(0);
  expect(JSON.parse(applied.out).removedRecordlessStoreIds).toEqual([orphan]);
  expect((await readdir(join(home, "attachments"))).sort()).toEqual(
    [leased, journalled, retained.id].sort(),
  );
});

test.skipIf(process.platform !== "linux")(
  "stale answered and closed submissions need confirmed submitter death",
  async () => {
    const active = await seed();
    const questionId = randomUUID();
    const closedId = randomUUID();
    const stored = JSON.parse(await readFile(active.path, "utf8"));
    stored.session.questions = [
      { question: { id: questionId }, answer: { questionId } },
      { question: { id: closedId } },
    ];
    stored.session.finishedAt = new Date().toISOString();
    stored.session.eventWatermark = 1;
    await writeFile(active.path, JSON.stringify(stored));
    await writeFile(
      active.journal,
      `${JSON.stringify({
        type: "question_closed",
        reason: "expired",
        questionId: closedId,
        originatingTurn: 1,
        number: 0,
        seq: 1,
        at: stored.session.finishedAt,
      })}\n`,
    );
    const modulePath = resolve(import.meta.dir, "../src/sessions.ts");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { currentOwner } from ${JSON.stringify(modulePath)}; console.log(JSON.stringify(await currentOwner()));`,
      ],
      { stdout: "pipe" },
    );
    const dead = JSON.parse(await new Response(child.stdout).text());
    expect(await child.exited).toBe(0);
    const root = join(home, "submissions", active.id);
    const stale = join(root, randomUUID());
    const live = join(root, randomUUID());
    const unknown = join(root, randomUUID());
    const closed = join(root, randomUUID());
    for (const [dir, owner, id] of [
      [stale, dead, questionId],
      [live, await currentOwner(), questionId],
      [unknown, { pid: 987654 }, questionId],
      [closed, dead, closedId],
    ]) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "manifest.json"),
        JSON.stringify({ sessionId: active.id, questionId: id, owner }),
      );
      await utimes(dir, 1, 1);
    }
    // A previous sweep or write can change directory mtime. The retained
    // manifest proves when this submission was staged.
    await utimes(join(closed, "manifest.json"), 1, 1);
    await utimes(closed, new Date(), new Date());
    expect((await run(age)).code).toBe(0);
    expect(await readdir(root)).toHaveLength(4);
    const applied = await run([...age, "--apply"]);
    expect(applied.code, applied.err).toBe(0);
    expect((await readdir(root)).sort()).toEqual(
      [live, unknown].map((dir) => dir.slice(root.length + 1)).sort(),
    );
    expect(await Bun.file(active.path).exists()).toBe(true);
  },
);
