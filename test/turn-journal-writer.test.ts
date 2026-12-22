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
import type { PermissionEvent } from "../src/contract.ts";
import { EarlyBuffer } from "../src/early-buffer.ts";
import { listSessions, startSession } from "../src/sessions.ts";
import type { Observation } from "../src/turn-events.ts";
import {
  readLatestFinalResponse,
  readLatestResponse,
  turnDeltas,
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
    await writer.observe(permission)?.write;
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

function initial(toolCallId: string): Extract<Observation, { type: "tool" }> {
  return {
    type: "tool",
    toolCallId,
    initial: true,
    at: "now",
    kind: "read",
    title: "Read",
  };
}

test("accepted activity is independent of first output and omission writes", async () => {
  const writer = await openTurnJournal(crypto.randomUUID());
  await writer.start("prompt");
  const tool = initial("call");
  expect(writer.observe(tool)?.activityAt).toBe(tool.at);
  expect(writer.observe({ ...tool, at: "later" })).toBeUndefined();
  const update = {
    ...tool,
    initial: false,
    at: "changed",
    status: "completed" as const,
  };
  expect(writer.observe(update)).toMatchObject({
    firstOutput: false,
    activityAt: "changed",
  });
  expect(
    writer.observe({ ...update, at: "title", titled: true, title: "file" })
      ?.activityAt,
  ).toBe("title");
  const omitted = writer.observe(initial("x".repeat(257)));
  expect(omitted?.write).toBeDefined();
  expect(omitted?.activityAt).toBeUndefined();
  expect(
    writer.observe({ type: "selection", at: "selection" })?.activityAt,
  ).toBeUndefined();
  expect(
    writer.observe({ type: "text", text: "", at: "empty" })?.activityAt,
  ).toBeUndefined();
  const request: PermissionEvent = {
    type: "permission",
    requestId: "id",
    toolKind: "read",
    description: "Read",
    at: "request",
    expiresAt: null,
    options: [],
    outcome: "pending",
    decidedAt: null,
    decidedBy: null,
    optionId: null,
    optionKind: null,
  };
  expect(writer.observe(request)?.activityAt).toBe("request");
  expect(
    writer.observe({
      ...request,
      outcome: "denied",
      decidedBy: "deny",
      decidedAt: "decision",
    })?.activityAt,
  ).toBe("decision");
  await writer.close("completed");
});

test("UTF-16 boundaries and malformed ids agree in snapshots and deltas", async () => {
  const session = await startSession("codex", home, null);
  const writer = await openTurnJournal(session.id);
  await writer.start("p");
  const [record] = await listSessions();
  const controller = new AbortController();
  const deltas = turnDeltas(record, { watch: true, signal: controller.signal });
  try {
    await deltas.next();
    const prefix = "🌿".repeat(128);
    writer.observe(initial(prefix));
    const observeInvalid = (id: unknown) => {
      const tool = initial(id as string);
      writer.observe(tool);
      writer.observe({ ...tool, initial: false });
    };
    observeInvalid(`${prefix}a`);
    await writer.observe({ type: "text", text: "boundary", at: "now" })?.write;
    expect((await snapshot()).turns[0].omittedEvents).toBe(1);
    for (const id of [
      prefix + "x".repeat(44),
      prefix + "y".repeat(44),
      undefined,
      7,
    ])
      observeInvalid(id);
    await writer.close("completed");
    await session.finish("completed", 0);
    const [turn] = (await snapshot()).turns;
    expect(turn.events?.filter((e) => e.type === "tool")).toMatchObject([
      { toolCallId: prefix },
    ]);
    expect(turn.omittedEvents).toBe(5);
    const counts = [];
    for await (const delta of deltas)
      if (
        delta.type === "turn_update" &&
        "fields" in delta &&
        delta.fields.omittedEvents !== undefined
      )
        counts.push(delta.fields.omittedEvents);
    expect(counts).toEqual([1, 2, 3, 4, turn.omittedEvents]);
  } finally {
    controller.abort();
    await deltas.return(undefined);
  }
});

test("old journals retain oversized tool ids", async () => {
  const session = await startSession("codex", home, null);
  const writer = await openTurnJournal(session.id);
  await writer.start("p");
  const toolCallId = "a".repeat(5000);
  await appendFile(
    join(home, "turns", `${session.id}.ndjson`),
    `${JSON.stringify({
      ...initial(toolCallId),
      number: 1,
      startedAt: "now",
      status: "pending",
      finishedAt: null,
    })}\n`,
  );
  await writer.close("completed");
  expect((await snapshot()).turns[0].events).toMatchObject([{ toolCallId }]);
});

test("early admission ignores stale updates and retains status changes at capacity", async () => {
  const early = new EarlyBuffer();
  for (let i = 0; i < 500; i++)
    early.push("s", { ...initial(`old${i}`), initial: false });
  for (let i = 0; i < 1000; i++) early.push("s", initial(String(i)));
  const update = {
    ...initial("0"),
    initial: false,
    status: "in_progress" as const,
  };
  for (let i = 0; i < 10000; i++) {
    early.push("s", update);
    early.push("s", { ...update, status: undefined });
  }
  expect(early.length).toBe(1001);
  early.push("s", { ...initial("0"), status: "completed" });
  const session = await startSession("codex", home, null);
  const writer = await openTurnJournal(session.id);
  writer.start("p");
  early.flush("s", writer.observe, writer.omit, writer.rememberOmission);
  await writer.close("completed");
  const [turn] = (await snapshot()).turns;
  expect(turn.events).toHaveLength(1000);
  expect(turn.events?.[0]).toMatchObject({
    toolCallId: "0",
    status: "completed",
  });
  expect(turn.omittedEvents).toBe(0);
});

test("overflow memory stays bounded in the buffer and live run scope", async () => {
  const early = new EarlyBuffer();
  const session = await startSession("codex", home, null);
  const writer = await openTurnJournal(session.id);
  for (let i = 0; i < 11000; i++) early.push("s", initial(String(i)));
  const remembered: string[] = [];
  early.flush("s", writer.observe, writer.omit, (id) => {
    remembered.push(id);
    writer.rememberOmission(id);
  });
  expect(remembered).toHaveLength(1000);
  for (const id of ["1000", "1999", "2000", "2000"])
    writer.observe(initial(id));
  await writer.close("completed");
  const lines = await readFile(
    join(home, "turns", `${session.id}.ndjson`),
    "utf8",
  );
  expect(lines.match(/"type":"omitted"/g)).toHaveLength(10002);
  expect((await snapshot()).runEvents).toHaveLength(1000);
});

test("100000 invalid initials use one buffer marker and one bounded-batch queue item", async () => {
  const early = new EarlyBuffer();
  const invalid = initial("x".repeat(257));
  for (let i = 0; i < 100000; i++) early.push("s", invalid);
  expect(early.length).toBe(1);
  const id = crypto.randomUUID();
  const writer = await openTurnJournal(id);
  const path = join(home, "turns", `${id}.ndjson`);
  const file = await open(path, "r");
  const prototype = Object.getPrototypeOf(file) as typeof file;
  await file.close();
  const writes = spyOn(prototype, "appendFile");
  try {
    early.flush("s", writer.observe, writer.omit, writer.rememberOmission);
    expect(writer.queuedEntries).toBe(1);
    await writer.close("completed");
    for (const [data] of writes.mock.calls)
      expect(String(data).length).toBeLessThanOrEqual(65536);
    expect(await readFile(path, "utf8")).toBe(
      JSON.stringify({ type: "omitted", number: 0 })
        .concat("\n")
        .repeat(100000),
    );
  } finally {
    writes.mockRestore();
  }
});

test("a later update refines the title of a streamed tool call", async () => {
  const session = await startSession("claude", home, null);
  const writer = await openTurnJournal(session.id);
  writer.start("prompt");
  const first = {
    ...initial("s1"),
    kind: "execute" as const,
    toolName: "Bash",
    title: "Bash",
    status: "pending" as const,
  };
  writer.observe(first);
  writer.observe({
    ...first,
    initial: false,
    title: "bun test",
    titled: true,
    status: "pending",
  });
  writer.observe({ ...first, initial: false, status: "completed" });
  await writer.close("completed");
  const [turn] = (await snapshot()).turns;
  expect(turn.events).toMatchObject([
    { toolCallId: "s1", title: "bun test", status: "completed" },
  ]);
});

test("a title-only update after completion keeps the finish time", async () => {
  const session = await startSession("claude", home, null);
  const writer = await openTurnJournal(session.id);
  writer.start("prompt");
  const call = { ...initial("s1"), kind: "execute" as const, title: "Bash" };
  writer.observe({ ...call, at: "t1" });
  writer.observe({ ...call, initial: false, at: "t2", status: "completed" });
  writer.observe({
    ...call,
    initial: false,
    at: "t3",
    title: "bun test",
    titled: true,
  });
  await writer.close("completed");
  const [turn] = (await snapshot()).turns;
  expect(turn.events).toMatchObject([
    { title: "bun test", status: "completed", finishedAt: "t2" },
  ]);
});

test("early buffering keeps title refinements of admitted calls only", async () => {
  const early = new EarlyBuffer();
  const call = { ...initial("s1"), kind: "execute" as const, title: "Bash" };
  const refine = (title: string, status?: "in_progress") => ({
    ...call,
    initial: false,
    title,
    titled: true,
    status,
  });
  early.push("s", call);
  // A refinement of a call the buffer never admitted stays out.
  early.push("s", { ...refine("unknown"), toolCallId: "other" });
  // An untitled update repeats the fallback and adds nothing.
  early.push("s", { ...call, initial: false });
  // Refinements between two status changes share one item.
  for (let i = 0; i < 1000; i++) early.push("s", refine(`bun test ${i}`));
  early.push("s", refine("bun test 999"));
  expect(early.length).toBe(2);
  early.push("s", refine("bun test 999", "in_progress"));
  early.push("s", refine("bun test --watch"));
  expect(early.length).toBe(4);
  const session = await startSession("claude", home, null);
  const writer = await openTurnJournal(session.id);
  writer.start("p");
  early.flush("s", writer.observe, writer.omit, writer.rememberOmission);
  await writer.close("completed");
  const [turn] = (await snapshot()).turns;
  expect(turn.events).toMatchObject([
    { toolCallId: "s1", title: "bun test --watch", status: "in_progress" },
  ]);
});

test("early buffering coalesces only consecutive title refinements", async () => {
  const early = new EarlyBuffer();
  const call = (toolCallId: string) => ({
    ...initial(toolCallId),
    kind: "execute" as const,
    title: "Bash",
  });
  const refine = (toolCallId: string, title: string) => ({
    ...call(toolCallId),
    initial: false,
    title,
    titled: true,
  });
  const text = (value: string): Observation => ({
    type: "text",
    at: "now",
    text: value,
    messageKey: "m",
  });
  early.push("s", call("a"));
  early.push("s", call("b"));
  early.push("s", refine("a", "one"));
  early.push("s", text("alpha"));
  early.push("s", refine("a", "two"));
  early.push("s", { ...call("b"), initial: false, status: "completed" });
  early.push("s", refine("a", "three"));
  early.push("s", text("beta"));
  // A run of refinements keeps one entry per call.
  for (let i = 0; i < 10000; i++) {
    early.push("s", refine("a", `a${i}`));
    early.push("s", refine("b", `b${i}`));
  }
  expect(early.length).toBe(10);
  early.push("s", { ...call("a"), initial: false, status: "completed" });
  const session = await startSession("claude", home, null);
  const writer = await openTurnJournal(session.id);
  writer.start("p");
  early.flush("s", writer.observe, writer.omit, writer.rememberOmission);
  await writer.close("completed");
  const lines = (
    await readFile(join(home, "turns", `${session.id}.ndjson`), "utf8")
  )
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "tool" || entry.type === "text")
    .map((entry) =>
      entry.type === "text"
        ? entry.text
        : `${entry.toolCallId}:${entry.title}:${entry.status}`,
    );
  expect(lines).toEqual([
    "a:Bash:pending",
    "b:Bash:pending",
    "a:one:pending",
    "alpha",
    "a:two:pending",
    "b:Bash:completed",
    "a:three:pending",
    "beta",
    "a:a9999:pending",
    "b:b9999:completed",
    "a:a9999:completed",
  ]);
  const [turn] = (await snapshot()).turns;
  expect(
    turn.events?.filter((event) => event.type === "text").map((e) => e.text),
  ).toEqual(["alpha", "beta"]);
});

test("the journal reports the latest kind of each call the turn admitted", async () => {
  const session = await startSession("claude", home, null);
  const writer = await openTurnJournal(session.id);
  writer.start("p");
  writer.observe({ ...initial("s1"), kind: "execute" });
  expect(writer.toolKind("s1")).toBe("execute");
  // A kind change without a status or title change writes nothing.
  expect(
    writer.observe({ ...initial("s1"), initial: false, kind: "read" }),
  ).toBeUndefined();
  expect(writer.toolKind("s1")).toBe("read");
  writer.rememberKind("s1", "edit");
  writer.rememberKind("s2", "edit");
  expect(writer.toolKind("s1")).toBe("edit");
  expect(writer.toolKind("s2")).toBeUndefined();
  writer.observe({ ...initial("s2"), initial: false, kind: "edit" });
  expect(writer.toolKind("s2")).toBeUndefined();
  writer.end("completed");
  writer.start("next");
  expect(writer.toolKind("s1")).toBeUndefined();
  await writer.close("completed");
});

test("early buffering replays interleaved title refinements in update order", async () => {
  const early = new EarlyBuffer();
  const call = (toolCallId: string) => ({
    ...initial(toolCallId),
    kind: "execute" as const,
    title: "Bash",
  });
  const refine = (toolCallId: string, title: string) => ({
    ...call(toolCallId),
    initial: false,
    title,
    titled: true,
  });
  early.push("s", call("a"));
  early.push("s", call("b"));
  early.push("s", refine("a", "A1"));
  early.push("s", refine("b", "B1"));
  early.push("s", refine("a", "A2"));
  expect(early.length).toBe(4);
  // A kind change without a title or status change is kept for the journal.
  early.push("s", { ...call("b"), initial: false, kind: "read" });
  expect(early.toolKind("b")).toBe("read");
  expect(early.length).toBe(4);
  const session = await startSession("claude", home, null);
  const writer = await openTurnJournal(session.id);
  writer.start("p");
  early.flush(
    "s",
    writer.observe,
    writer.omit,
    writer.rememberOmission,
    writer.rememberKind,
  );
  expect(writer.toolKind("a")).toBe("execute");
  expect(writer.toolKind("b")).toBe("read");
  await writer.close("completed");
  const lines = (
    await readFile(join(home, "turns", `${session.id}.ndjson`), "utf8")
  )
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "tool")
    .map((entry) => `${entry.toolCallId}:${entry.title}`);
  expect(lines).toEqual(["a:Bash", "b:Bash", "b:B1", "a:A2"]);
});
