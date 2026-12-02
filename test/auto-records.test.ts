import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sessionRecordName } from "../src/sessions.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const records = new URL("../src/auto/records.ts", import.meta.url).href;
const node = Bun.which("node") ?? "node";
const rung = {
  id: "quick",
  target: "codex",
  model: "test-model",
  effort: "low",
};
const selection = {
  dispatcher: "mine",
  profile: {
    kind: "change",
    difficulty: "easy",
    confidence: 0.4,
    failure_cost: "low",
    failure_reason: "none",
    needs: { write: true, shell: true, web: false },
    acceptance_criteria: [
      { text: "Save the chosen rung", required: true, checkable_by: "diff" },
    ],
    task_type: "code.feature",
  },
  effectiveDifficulty: "medium",
  rungs: [
    { rung, eligible: true, reasons: [] },
    {
      rung: { ...rung, id: "deep", effort: "high" },
      eligible: false,
      reasons: ["not_advertised"],
    },
  ],
  chosenRung: rung,
  strategy: "start_substituted",
  selectionRuleVersion: 1,
  profileAdapterType: "openai-compatible",
  profileModel: "provider-model",
  profileRequests: 2,
  profileDurationMs: 125.5,
};
let root: string;
let home: string;
let dbPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "taube-records-"));
  home = join(root, "store with spaces #");
  dbPath = join(home, "records.sqlite");
});
afterEach(() => rm(root, { recursive: true, force: true }));

function spawn(args: string[], dispatcher = "mine") {
  return Bun.spawn([node, ...args], {
    cwd: root,
    env: {
      HOME: root,
      LOSOFT_TAUBE_HOME: home,
      PATH: root,
      TAUBE_DISPATCHER: dispatcher,
      NODE_NO_WARNINGS: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
}
async function result(child: ReturnType<typeof spawn>) {
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}
function invoke(code: string, input: unknown) {
  return spawn([
    "--input-type=module",
    "-e",
    `import { insertRecord, finalizeRecord } from ${JSON.stringify(records)};
     const input = JSON.parse(process.argv[1]);
     ${code}`,
    JSON.stringify(input),
  ]);
}
async function insert(sessionId: string, dispatcher: string | null = "mine") {
  const inserted = await result(
    invoke("insertRecord(input);", { ...selection, sessionId, dispatcher }),
  );
  expect(inserted).toEqual({ code: 0, out: "", err: "" });
}
async function list(...args: string[]) {
  const { code, out, err } = await result(spawn([cli, "records", ...args]));
  expect({ code, err }).toEqual({ code: 0, err: "" });
  return JSON.parse(out).records;
}

test("stores selected records by session ID and finalizes an open measures object without the brief or response", async () => {
  const sessionId = randomUUID();
  const inserted = await result(
    invoke("insertRecord(input);", {
      ...selection,
      sessionId,
      brief: "original private brief",
      response: "original private response",
    }),
  );
  expect(inserted).toEqual({ code: 0, out: "", err: "" });
  expect(await list()).toEqual([
    {
      ...selection,
      sessionId,
      createdAt: expect.any(String),
      outcome: "selected",
      measures: null,
    },
  ]);
  const measures = { attempts: [{ durationMs: 3 }], score: null };
  const duplicate = await result(
    invoke("insertRecord(input);", { ...selection, sessionId }),
  );
  expect(duplicate.code).toBe(1);
  const finalized = await result(
    invoke('finalizeRecord(input.sessionId, "completed", input.measures);', {
      sessionId,
      measures,
    }),
  );
  expect(finalized).toEqual({ code: 0, out: "", err: "" });
  expect(await list()).toEqual([
    {
      ...selection,
      sessionId,
      createdAt: expect.any(String),
      outcome: "completed",
      measures,
    },
  ]);
  const bytes = await Bun.file(dbPath).text();
  expect(bytes).not.toContain("original private brief");
  expect(bytes).not.toContain("original private response");
});

test("concurrent record writers wait for a held SQLite write lock", async () => {
  await insert(randomUUID());
  using lock = new Database(dbPath);
  lock.exec("BEGIN IMMEDIATE");
  const children = Array.from({ length: 3 }, () =>
    invoke('console.log("ready"); insertRecord(input);', {
      ...selection,
      sessionId: randomUUID(),
    }),
  );
  try {
    await Promise.all(
      children.map(async (child) => {
        const reader = child.stdout.getReader();
        try {
          const chunk = await reader.read();
          expect(new TextDecoder().decode(chunk.value)).toBe("ready\n");
        } finally {
          reader.releaseLock();
        }
      }),
    );
    await Bun.sleep(100);
    expect(children.map((child) => child.exitCode)).toEqual([null, null, null]);
  } finally {
    lock.exec("ROLLBACK");
    const writes = await Promise.all(
      children.map(async (child) => ({
        code: await child.exited,
        err: await new Response(child.stderr).text(),
      })),
    );
    expect(writes).toEqual(children.map(() => ({ code: 0, err: "" })));
  }
  expect(await list()).toHaveLength(4);
});

test("records use session dispatcher scopes and show terminal unfinalized records as unknown", async () => {
  const terminal = randomUUID();
  const active = randomUUID();
  const other = randomUUID();
  const unowned = randomUUID();
  await insert(terminal);
  await insert(active);
  await insert(other, "other");
  await insert(unowned, null);
  const finalized = await result(
    invoke('finalizeRecord(input, "failed", {});', other),
  );
  expect(finalized.code).toBe(0);
  const sessions = join(home, "sessions");
  await mkdir(sessions);
  const session = {
    id: terminal,
    requestId: "named",
    dispatcher: "mine",
    status: "interrupted",
  };
  await writeFile(
    join(sessions, sessionRecordName(session)),
    JSON.stringify({ session }),
  );
  await writeFile(join(sessions, `${randomUUID()}.json`), "broken JSON");
  await writeFile(join(sessions, `${active}.json`), "null");
  const summary = async (...args: string[]) =>
    (await list(...args)).map(
      ({ sessionId, outcome }: { sessionId: string; outcome: string }) => [
        sessionId,
        outcome,
      ],
    );
  const mine = [
    [active, "selected"],
    [terminal, "unknown"],
  ];
  expect(await summary()).toEqual(mine);
  expect(await summary("--mine")).toEqual(mine);
  expect(await summary("--dispatcher", "other")).toEqual([[other, "failed"]]);
  expect(await summary("--all")).toEqual([
    [unowned, "selected"],
    [other, "failed"],
    ...mine,
  ]);
  for (const [args, dispatcher] of [
    [["--mine", "--all"], "mine"],
    [["--dispatcher", " "], "mine"],
    [[], ""],
  ] as const) {
    const invalid = await result(spawn([cli, "records", ...args], dispatcher));
    expect(invalid.code).toBe(1);
    expect(invalid.out).toBe("");
  }
  using db = new Database(dbPath, { readonly: true });
  expect(
    db.query("SELECT outcome FROM records WHERE session_id = ?").get(terminal),
  ).toEqual({ outcome: "selected" });
});

test("records returns an empty list without creating an absent home or database", async () => {
  expect(await list("--all")).toEqual([]);
  expect(await readdir(root)).toEqual([]);
  await mkdir(home);
  expect(await list("--all")).toEqual([]);
  expect(await readdir(home)).toEqual([]);
});

test("help marks records and its database experimental", async () => {
  const { code, out } = await result(spawn([cli, "--help"]));
  expect(code).toBe(0);
  expect(out).toContain("taube records [--dispatcher ID | --mine | --all]");
  expect(out).toContain("records lists experimental");
  expect(out).toContain("experimental records.sqlite");
});
