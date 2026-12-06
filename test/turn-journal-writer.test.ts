import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  appendFile,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSessions, startSession } from "../src/sessions.ts";
import type { Observation, PermissionEvent } from "../src/turn-events.ts";
import {
  readLatestFinalResponse,
  readLatestResponse,
  turnHistory,
} from "../src/turn-history.ts";
import { openTurnJournal } from "../src/turn-journal.ts";

let home: string;
let previousHome: string | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-journal-"));
  previousHome = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

test("journal creation validates the ID, uses private modes and excludes other writers", async () => {
  await expect(openTurnJournal("../escape")).rejects.toThrow(/session ID/);
  expect(await readdir(home)).toEqual([]);
  const id = crypto.randomUUID();
  const journal = await openTurnJournal(id);
  try {
    const directory = join(home, "turns");
    const path = join(directory, `${id}.ndjson`);
    expect(await readFile(path, "utf8")).toBe("");
    if (process.platform !== "win32") {
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    await expect(openTurnJournal(id)).rejects.toThrow(/EEXIST/);
  } finally {
    await journal.close("failed");
  }
});

test("bursts share a flush, preserve turn boundaries and drain before close", async () => {
  const id = crypto.randomUUID();
  const path = join(home, "turns", `${id}.ndjson`);
  const journal = await openTurnJournal(id);
  expect(() => journal.text("early")).toThrow();
  const prompt = '  雨\n"\u0000🌲  ';
  const firstWrite = journal.start(prompt);
  expect(() => journal.start("overlap")).toThrow();
  const fragment = '🌧️\r\n\\"';
  for (let i = 0; i < 2047; i++) journal.text(fragment);
  expect(journal.text(fragment)).toBe(firstWrite);
  await firstWrite;
  const first = await readFile(path, "utf8");
  expect(first.endsWith("\n")).toBe(true);
  journal.setStopReason("end_turn");
  journal.end("completed");
  expect(() => journal.text("between")).toThrow();
  journal.start("follow-up");
  journal.text("tail");
  const closing = journal.close("interrupted");
  expect(() => journal.start("late")).toThrow();
  expect(() => journal.text("late")).toThrow();
  expect(() => journal.end("failed")).toThrow();
  await closing;
  const final = await readFile(path, "utf8");
  expect(final.startsWith(first)).toBe(true);
  expect(final.endsWith("\n")).toBe(true);
  const iso = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  expect(
    final
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    { type: "start", number: 1, startedAt: iso, prompt },
    { type: "text", at: iso, number: 1, text: fragment.repeat(2048) },
    {
      type: "end",
      number: 1,
      finishedAt: iso,
      status: "completed",
      stopReason: "end_turn",
    },
    { type: "start", number: 2, startedAt: iso, prompt: "follow-up" },
    { type: "text", at: iso, number: 2, text: "tail" },
    {
      type: "end",
      number: 2,
      finishedAt: iso,
      status: "interrupted",
      stopReason: null,
    },
  ]);
});

test("an in-flight append failure rejects the final drain and prevents a later end record", async () => {
  const id = crypto.randomUUID();
  const journal = await openTurnJournal(id);
  const path = join(home, "turns", `${id}.ndjson`);
  const file = await open(path, "r");
  const prototype = Object.getPrototypeOf(file) as typeof file;
  await file.close();
  const entered = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  const append = spyOn(prototype, "appendFile").mockImplementation(() => {
    entered.resolve();
    return write.promise;
  });
  try {
    const started = journal.start("prompt");
    await entered.promise;
    journal.text("small chunk");
    expect(journal.backpressure).toBeUndefined();
    const text = journal.text("a".repeat(128 * 1024));
    expect(journal.backpressure).toBe(text);
    const closed = journal.close("failed");
    const drains = Promise.allSettled([started, text, closed]);
    const error = new Error("disk full");
    write.reject(error);
    for (const result of await drains)
      expect(result).toEqual({ status: "rejected", reason: error });
    expect(append).toHaveBeenCalledTimes(1);
    expect(() => journal.text("late")).toThrow();
    expect(await readFile(path, "utf8")).toBe("");
  } finally {
    append.mockRestore();
  }
});

test("final text is visible only after a complete journal end for the latest turn", async () => {
  const id = crypto.randomUUID();
  const path = join(home, "turns", `${id}.ndjson`);
  expect(await readLatestFinalResponse(id)).toBeNull();
  const journal = await openTurnJournal(id);
  await journal.start("first");
  await journal.text("old transcript");
  journal.setStopReason("end_turn");
  await journal.end("completed");
  // This is the on-disk format used before final-response capture.
  expect(await readLatestFinalResponse(id)).toBeNull();
  await journal.start("second");
  await journal.text("identified answer");
  journal.setStopReason("end_turn", "identified answer");
  await journal.close("completed");
  expect(await readLatestFinalResponse(id)).toBe("identified answer");

  await appendFile(path, '{"type":"start","number":3');
  expect(await readLatestFinalResponse(id)).toBeNull();
  await appendFile(path, ',"prompt":"third","startedAt":"now"}\n');
  expect(await readLatestFinalResponse(id)).toBeNull();
  await appendFile(path, '{"type":"text","number":3,"text":"α"}\n');
  const end = Buffer.from(
    JSON.stringify({
      type: "end",
      number: 3,
      status: "completed",
      stopReason: "end_turn",
      finishedAt: "later",
      finalResponse: "α",
    }),
  );
  const split = end.indexOf("α") + 1;
  await appendFile(path, end.subarray(0, split));
  expect(await readLatestFinalResponse(id)).toBeNull();
  await appendFile(path, end.subarray(split));
  expect(await readLatestFinalResponse(id)).toBeNull();
  await appendFile(path, "\n");
  expect(await readLatestFinalResponse(id)).toBe("α");
});

test("unkeyed text continues the current message across journal flushes", async () => {
  const id = crypto.randomUUID();
  const journal = await openTurnJournal(id);
  await journal.start("prompt");
  await journal.text("legacy ");
  await journal.text("progress", "id:one");
  await journal.text(" and ");
  await journal.text("details", "id:one");
  await journal.text("...");
  await journal.text("answer", "id:two");
  await journal.close("completed");
  expect(await readLatestResponse(id)).toBe(
    "legacy progress and details...\n\nanswer",
  );
});

async function snapshot() {
  const [session] = await listSessions();
  const snapshots = turnHistory(session, {
    watch: false,
    signal: new AbortController().signal,
  });
  for await (const view of snapshots) return view;
  throw new Error("Missing snapshot");
}

test("ordered text and tool updates keep first position and cap distinct calls", async () => {
  const session = await startSession("codex", home, null);
  const writer = await openTurnJournal(session.id);
  const at = "2026-01-01T00:00:00.001Z";
  const later = "2026-01-01T00:00:00.002Z";
  writer.start("prompt");
  const tool: Observation = {
    type: "tool",
    toolCallId: "0",
    kind: "read",
    toolName: "Read",
    title: "file",
    status: "pending",
    initial: true,
    at,
  };
  writer.text("A", "one", at);
  writer.observe(tool);
  writer.text("B", "one", later);
  writer.observe({ ...tool, initial: false, status: "completed", at: later });
  writer.text("C", undefined, later);
  writer.observe({ ...tool, initial: false, status: "completed" });
  writer.text("D", "one", later);
  writer.text("E", "two", later);
  for (let i = 1; i <= 1002; i++)
    writer.observe({ ...tool, toolCallId: String(i) });
  await writer.close("completed");
  const [turn] = (await snapshot()).turns;
  expect(turn.firstOutputAt).toBe(at);
  expect(turn.response).toBe("ABCD\n\nE");
  expect(turn.omittedEvents).toBe(3);
  expect(turn.events).toHaveLength(1004);
  expect(turn.events?.slice(0, 6)).toMatchObject([
    { type: "text", text: "A", at },
    {
      type: "tool",
      title: "file",
      toolName: "Read",
      status: "completed",
      startedAt: at,
      finishedAt: later,
    },
    { type: "text", text: "B", at: later },
    { type: "text", text: "CD", at: later },
    { type: "text", text: "E", at: later },
    { type: "tool", toolCallId: "1", finishedAt: null },
  ]);
});

test.each([true, false])(
  "pending permission after owner death projects the terminal time (turn %s)",
  async (inTurn) => {
    const session = await startSession("codex", home, null);
    const writer = await openTurnJournal(session.id);
    const at = new Date().toISOString();
    const permission: PermissionEvent = {
      type: "permission",
      requestId: "req",
      toolCallId: "id",
      toolKind: "edit",
      description: "Edit",
      options: [],
      at,
      expiresAt: at,
      decidedAt: null,
      decidedBy: null,
      outcome: "pending",
      optionId: null,
      optionKind: null,
    };
    if (inTurn) writer.start("p");
    await writer.observe(permission);
    const live = await snapshot();
    expect(inTurn ? live.turns[0].events : live.runEvents).toEqual([
      permission,
    ]);
    await writer.close("interrupted");
    await session.finish("interrupted", 1);
    const done = await snapshot();
    const [record] = await listSessions();
    const time = inTurn ? done.turns[0].finishedAt : record.finishedAt;
    expect(inTurn ? done.turns[0].events : done.runEvents).toEqual([
      {
        ...permission,
        outcome: "cancelled",
        decidedBy: "runner",
        decidedAt: time,
      },
    ]);
  },
);

test("unknown journal entries and empty turns do not create events", async () => {
  const session = await startSession("codex", home, null);
  const writer = await openTurnJournal(session.id);
  await writer.start("");
  await appendFile(
    join(home, "turns", `${session.id}.ndjson`),
    '{"type":"future","number":999}\n',
  );
  await writer.close("completed");
  expect((await snapshot()).turns[0]).not.toHaveProperty("events");
});
