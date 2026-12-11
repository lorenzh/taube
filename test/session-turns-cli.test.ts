import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { sessionRecordPath, startSession } from "../src/sessions.ts";
import { noCaller } from "./fixtures/caller-env.ts";
import {
  cliTestTimeoutMs,
  scaled,
  useCliTestTimeout,
} from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
let home: string;
let previousHome: string | undefined;
const children: ReturnType<typeof launch>[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-turns-cli-"));
  previousHome = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
});

afterEach(async () => {
  for (const { child } of children) child.kill();
  await Promise.all(children.splice(0).map((run) => run.done));
  if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previousHome;
  await rm(home, { force: true, recursive: true });
});

function launch(args: string[], dispatcher = "owner") {
  const child = spawn(Bun.which("node") ?? "node", [cli, "sessions", ...args], {
    env: {
      ...process.env,
      LOSOFT_TAUBE_HOME: home,
      TAUBE_DISPATCHER: dispatcher,
      ...noCaller,
      NODE_NO_WARNINGS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: cliTestTimeoutMs,
  });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    err += chunk;
  });
  const done = new Promise((resolve) =>
    child.once("close", (code) => resolve({ code, err })),
  );
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  async function next() {
    const line = await lines.next();
    if (line.done) throw new Error(`Unexpected EOF: ${err}`);
    return JSON.parse(line.value);
  }
  return { child, done, lines, next };
}

function run(args: string[], dispatcher?: string) {
  const child = launch(args, dispatcher);
  children.push(child);
  return child;
}

async function once(args: string[], dispatcher?: string) {
  const { done, lines } = run(args, dispatcher);
  const output: string[] = [];
  for await (const line of lines) output.push(line);
  return { status: await done, out: output.join("\n") };
}

const ok = { code: 0, err: "" };
const ndjson = (...entries: object[]) =>
  entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
const start = (number: number, prompt: string) => ({
  type: "start",
  number,
  startedAt: "2026-03-01T10:00:00Z",
  prompt,
});
const text = (number: number, text: string) => ({ type: "text", number, text });
const end = (number: number) => ({
  type: "end",
  number,
  finishedAt: "2026-03-01T10:05:00Z",
  status: "completed",
  stopReason: "end_turn",
});
const directory = () => join(home, "turns");
const journal = (id: string) => join(directory(), `${id}.ndjson`);

test(
  "scoped snapshots preserve full text, UTF-8, turn order and terminal outcomes",
  async () => {
    const session = await startSession("grok", ".", "owner");
    await mkdir(directory(), { recursive: true });
    const prompt = "  🚲\n".repeat(220_000);
    const response = '  "\r\n🌱'.repeat(190_000);
    await writeFile(
      journal(session.id),
      ndjson(
        start(1, prompt),
        text(1, response),
        text(1, "end "),
        end(1),
        start(2, "next\n"),
        text(2, "partial"),
      ),
    );
    await session.finish("failed", 1);

    const args = ["turns", session.id];
    const snapshot = await once([...args, "--mine"]);
    expect(snapshot.status).toEqual(ok);
    expect(JSON.parse(snapshot.out)).toEqual({
      sessionId: session.id,
      available: true,
      turns: [
        {
          number: 1,
          firstOutputAt: null,
          omittedEvents: 0,
          promptDelivered: null,
          prompt,
          response: `${response}end `,
          startedAt: start(1, "").startedAt,
          finishedAt: end(1).finishedAt,
          status: "completed",
          stopReason: "end_turn",
        },
        {
          number: 2,
          firstOutputAt: null,
          omittedEvents: 0,
          promptDelivered: null,
          prompt: "next\n",
          response: "partial",
          startedAt: start(2, "").startedAt,
          finishedAt: expect.any(String),
          status: "failed",
          stopReason: null,
        },
      ],
    });
    const wrong = await once(args, "other");
    expect(wrong.out).toBe("");
    expect(wrong.status).toEqual({
      code: 1,
      err: expect.stringContaining("selected scope"),
    });
    for (const args of [
      ["list", "--all"],
      ["watch", "--all", "--once", "--id", session.id],
      ["wait", "--all", session.id],
    ]) {
      const result = await once(args);
      expect(result.status).toEqual(ok);
      expect(result.out).not.toContain('"prompt"');
      expect(result.out).not.toContain("🚲");
      expect(result.out).not.toContain("response");
      expect(result.out).not.toContain("🌱");
    }
  },
  scaled(15_000),
);

test("request IDs select terminal transcripts within the chosen dispatcher", async () => {
  const requestId = "named/job";
  const mine = await startSession("grok", ".", "owner", undefined, {
    requestId,
  });
  const theirs = await startSession("grok", ".", "other", undefined, {
    requestId,
  });
  await mkdir(directory(), { recursive: true });
  await writeFile(journal(mine.id), ndjson(start(1, "mine"), end(1)));
  await writeFile(journal(theirs.id), ndjson(start(1, "theirs"), end(1)));
  await Promise.all([
    mine.finish("completed", 0),
    theirs.finish("completed", 0),
  ]);

  const args = ["turns", "--request-id", requestId];
  const [positional, named, explicit, foreign, ambiguous] = await Promise.all([
    once(["turns", mine.id]),
    once(args),
    once([...args, "--dispatcher", "other"]),
    once(args, "unrelated"),
    once([...args, "--all"]),
  ]);
  expect(positional.status).toEqual(ok);
  expect(named).toEqual(positional);
  expect(JSON.parse(named.out)).toEqual({
    sessionId: mine.id,
    available: true,
    turns: [expect.objectContaining({ prompt: "mine", status: "completed" })],
  });
  expect(explicit.status).toEqual(ok);
  expect(JSON.parse(explicit.out)).toEqual({
    sessionId: theirs.id,
    available: true,
    turns: [expect.objectContaining({ prompt: "theirs", status: "completed" })],
  });
  expect(foreign).toEqual({
    out: "",
    status: { code: 1, err: expect.stringContaining("was not found") },
  });
  expect(ambiguous).toEqual({
    out: "",
    status: { code: 1, err: expect.stringContaining("is ambiguous") },
  });
});

const callerFilter = [
  "--caller-harness",
  "claude",
  "--caller-session-id=-alpha",
];
const savedCaller = { host: "claude", conversationId: "-alpha" };

test(
  "caller-scoped list and turns agree across dispatchers and legacy records",
  async () => {
    const canonical = "claude:-alpha";
    const records = [
      { dispatcher: "shared", caller: { ...savedCaller, source: "detected" } },
      { dispatcher: null, caller: { ...savedCaller, source: "provided" } },
      { dispatcher: canonical },
      {
        dispatcher: "shared",
        caller: { ...savedCaller, conversationId: "beta", source: "detected" },
      },
      {
        dispatcher: canonical,
        caller: { ...savedCaller, host: "codex", source: "provided" },
      },
      { dispatcher: canonical, caller: { ...savedCaller, source: "unknown" } },
      { dispatcher: canonical, caller: savedCaller },
      { dispatcher: canonical, caller: null },
      { dispatcher: `${canonical}-other` },
    ].map((record, index) => ({
      id: randomUUID(),
      requestId: index < 2 ? "reused" : `job-${index}`,
      target: "grok",
      cwd: ".",
      status: "completed",
      startedAt: "2026-03-01T10:00:00Z",
      finishedAt: "2026-03-01T10:05:00Z",
      exitCode: 0,
      ...record,
    }));
    await mkdir(join(home, "sessions"));
    await mkdir(directory());
    for (const session of records) {
      await writeFile(sessionRecordPath(session), JSON.stringify({ session }));
      await writeFile(
        journal(session.id),
        ndjson(start(1, session.id), end(1)),
      );
    }
    const allowed = records.slice(0, 3);
    const listed = await once(["list", ...callerFilter], "unrelated");
    expect(listed.status).toEqual(ok);
    expect(
      JSON.parse(listed.out)
        .sessions.map((row: { id: string }) => row.id)
        .sort(),
    ).toEqual(allowed.map(({ id }) => id).sort());

    for (const { id } of allowed) {
      const result = await once(["turns", id, ...callerFilter], "unrelated");
      expect(result.status).toEqual(ok);
      expect(JSON.parse(result.out)).toMatchObject({
        sessionId: id,
        turns: [{ prompt: id }],
      });
    }
    for (const { id, requestId } of records.slice(3)) {
      const notFound = {
        out: "",
        status: { code: 1, err: expect.stringContaining("selected scope") },
      };
      const positional = await once(["turns", id, ...callerFilter, "--watch"]);
      expect(positional).toEqual(notFound);
      const named = await once([
        "turns",
        "--request-id",
        requestId,
        ...callerFilter,
      ]);
      expect(named).toEqual(notFound);
    }
    const legacy = await once([
      "turns",
      "--request-id",
      "job-2",
      ...callerFilter,
    ]);
    expect(legacy.status).toEqual(ok);
    expect(JSON.parse(legacy.out).sessionId).toBe(allowed[2].id);
    const ambiguous = await once([
      "turns",
      "--request-id",
      "reused",
      ...callerFilter,
    ]);
    expect(ambiguous).toEqual({
      out: "",
      status: { code: 1, err: expect.stringContaining("is ambiguous") },
    });
  },
  scaled(15_000),
);

test("caller-scoped turn watch stops if refreshed metadata no longer matches", async () => {
  const session = await startSession("grok", ".", "shared", undefined, {
    caller: { ...savedCaller, source: "provided" },
  });
  const { done, next } = run(["turns", session.id, "--watch", ...callerFilter]);
  expect(await next()).toMatchObject({ sessionId: session.id });
  const path = sessionRecordPath({ id: session.id, dispatcher: "shared" });
  const stored = JSON.parse(await readFile(path, "utf8"));
  stored.session.caller.conversationId = "beta";
  await writeFile(path, JSON.stringify(stored));
  expect(await done).toEqual({
    code: 1,
    err: expect.stringContaining("changed identity"),
  });
});

test.each([
  ["deltas without watch", ["id", "--deltas"], "--deltas requires --watch"],
  ["no selector", [], "Usage:"],
  ["both selectors", ["id", "--request-id", "name"], "Usage:"],
  ["extra positional", ["id", "another"], "Usage:"],
  [
    "repeated request ID",
    ["--request-id=name", "--request-id", "name"],
    "Usage:",
  ],
  ["empty positional ID", [""], "Usage:"],
  ["empty request ID", ["--request-id="], "non-empty value"],
  ["blank request ID", ["--request-id", "  "], "non-empty value"],
  ["missing request ID value", ["--request-id"], "--request-id"],
] as const)("turns rejects %s", async (_label, args, expected) => {
  expect(await once(["turns", ...args])).toEqual({
    out: "",
    status: { code: 1, err: expect.stringContaining(expected) },
  });
});

test("owner death between transmission and confirmation has an unknown delivery outcome", async () => {
  const id = randomUUID();
  await mkdir(join(home, "sessions"), { recursive: true });
  await writeFile(
    join(home, "sessions", `${id}.json`),
    JSON.stringify({
      owner: { pid: process.pid, identity: null },
      session: {
        id,
        dispatcher: "owner",
        target: "grok",
        cwd: ".",
        status: "interrupted",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
      },
    }),
  );
  const inFlight = randomUUID();
  const waiting = randomUUID();
  await mkdir(directory());
  await writeFile(
    journal(id),
    ndjson(
      { type: "queued", messageId: inFlight },
      { type: "queued", messageId: waiting },
      { type: "sending", messageId: inFlight },
    ),
  );
  const result = await once(["turns", id]);
  expect(result.status).toEqual(ok);
  expect(JSON.parse(result.out).messages).toEqual([
    {
      messageId: inFlight,
      promptDelivered: null,
      status: "unknown",
      turnNumber: null,
    },
    {
      messageId: waiting,
      promptDelivered: null,
      status: "discarded",
      turnNumber: null,
    },
  ]);
});

test("completed legacy and empty journals give a single final snapshot and EOF", async () => {
  const session = await startSession("grok", ".", "owner");
  await session.finish("completed", 0);
  await rm(journal(session.id), { force: true });
  const args = ["turns", session.id, "--watch", "--dispatcher", "owner"];
  const expected = { sessionId: session.id, available: false, turns: [] };
  const legacy = await once(args, "other");
  expect(legacy.status).toEqual(ok);
  expect(JSON.parse(legacy.out)).toEqual(expected);
  await mkdir(directory(), { recursive: true });
  await writeFile(journal(session.id), "");
  const empty = await once(args);
  expect(empty.status).toEqual(ok);
  expect(JSON.parse(empty.out)).toEqual({ ...expected, available: true });
});

test(
  "watch follows a late journal across partial UTF-8 records and drains a named session on finish",
  async () => {
    const session = await startSession("grok", ".", "owner", undefined, {
      requestId: "named/job",
    });
    await rm(directory(), { recursive: true, force: true });
    const { lines, done, next } = run([
      "turns",
      "--request-id",
      "named/job",
      "--all",
      "--watch",
    ]);
    expect(await next()).toEqual({
      sessionId: session.id,
      available: false,
      turns: [],
    });

    // Any accidental rescan of the entire store will now fail.
    await writeFile(join(home, "sessions", "unrelated.json"), "{");
    await mkdir(directory());
    const path = journal(session.id);
    const at = new Date().toISOString();
    const bytes = Buffer.from(ndjson({ ...text(1, "🌱\n"), at }));
    const split = bytes.indexOf(Buffer.from("🌱")) + 1;
    await writeFile(
      path,
      Buffer.concat([
        Buffer.from(ndjson(start(1, "live"))),
        bytes.subarray(0, split),
      ]),
    );
    expect((await next()).turns).toEqual([
      expect.objectContaining({
        prompt: "live",
        response: "",
        status: "running",
      }),
    ]);
    await appendFile(path, bytes.subarray(split));
    expect((await next()).turns[0]).toMatchObject({
      response: "🌱\n",
      firstOutputAt: at,
      events: [{ type: "text", text: "🌱\n", at }],
    });

    await appendFile(path, `${ndjson(text(1, "last"), end(1))}{"unfinished":`);
    await session.finish("completed", 0);
    let final: { turns: unknown[] } | undefined;
    for await (const line of lines) final = JSON.parse(line);
    expect(final?.turns).toEqual([
      expect.objectContaining({
        response: "🌱\nlast",
        finishedAt: end(1).finishedAt,
        status: "completed",
        stopReason: "end_turn",
      }),
    ]);
    expect(await done).toEqual(ok);
  },
  scaled(10_000),
);

test(
  "watch prints the final snapshot once when the session finishes unchanged",
  async () => {
    const session = await startSession("grok", ".", "owner");
    await mkdir(directory(), { recursive: true });
    await writeFile(journal(session.id), ndjson(start(1, "live")));
    const { lines, done, next } = run(["turns", session.id, "--watch"]);
    expect((await next()).turns[0].status).toBe("running");
    await appendFile(journal(session.id), ndjson(text(1, "done"), end(1)));
    expect((await next()).turns).toEqual([
      expect.objectContaining({ response: "done", status: "completed" }),
    ]);
    await session.finish("completed", 0);
    expect((await lines.next()).done).toBe(true);
    expect(await done).toEqual(ok);
  },
  scaled(10_000),
);

test("watch of a finished session prints one snapshot", async () => {
  const session = await startSession("grok", ".", "owner");
  await mkdir(directory(), { recursive: true });
  await writeFile(
    journal(session.id),
    ndjson(start(1, "live"), text(1, "done"), end(1)),
  );
  await session.finish("completed", 0);
  const result = await once(["turns", session.id, "--watch"]);
  expect(result.status).toEqual(ok);
  expect(result.out.split("\n")).toHaveLength(1);
  const snapshot = JSON.parse(result.out);
  expect(snapshot).not.toHaveProperty("seq");
  expect(snapshot).not.toHaveProperty("type");
  expect(snapshot.turns).toEqual([
    expect.objectContaining({ response: "done", status: "completed" }),
  ]);
  const deltas = await once(["turns", session.id, "--watch", "--deltas"]);
  expect(deltas.status).toEqual(ok);
  expect(deltas.out.split("\n").map((line) => JSON.parse(line))).toEqual([
    { ...snapshot, type: "snapshot", seq: 0 },
    { type: "session", seq: 1, available: true, status: "completed" },
  ]);
});

test(
  "watch notices owner death with no journal or status write",
  async () => {
    const id = randomUUID();
    const owner = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import { startSession } from "./src/sessions.ts";
    await startSession("grok", ".", "owner", process.argv[1]);
    console.log("ready");
    setInterval(() => {}, 60000);
  `,
        id,
      ],
      {
        cwd: resolve(import.meta.dir, ".."),
        env: { ...process.env, LOSOFT_TAUBE_HOME: home },
        stdout: "pipe",
      },
    );
    try {
      expect((await owner.stdout.getReader().read()).done).toBe(false);
      await mkdir(directory(), { recursive: true });
      const inflight = randomUUID();
      await writeFile(
        journal(id),
        ndjson(
          permission(0),
          start(1, "live"),
          text(1, "visible"),
          permission(1),
          { type: "queued", messageId: inflight },
          { type: "sending", messageId: inflight },
        ),
      );
      const deltas = run(["turns", id, "--watch", "--deltas"]);
      const replay = deltaReader(deltas);
      await replay.next();
      const { lines, done, next } = run(["turns", id, "--watch"]);
      expect((await next()).turns[0].status).toBe("running");
      const messageId = randomUUID();
      await appendFile(journal(id), ndjson({ type: "queued", messageId }));
      expect((await next()).messages).toEqual([
        {
          messageId: inflight,
          promptDelivered: null,
          status: "queued",
          turnNumber: null,
        },
        {
          messageId,
          promptDelivered: null,
          status: "queued",
          turnNumber: null,
        },
      ]);
      expect((await replay.next()).message.messageId).toBe(messageId);
      await writeFile(join(home, "sessions", "unrelated.json"), "{");
      owner.kill("SIGKILL");
      await owner.exited;
      const terminal = await next();
      expect(terminal.messages).toEqual([
        {
          messageId: inflight,
          promptDelivered: null,
          status: "unknown",
          turnNumber: null,
        },
        {
          messageId,
          promptDelivered: null,
          status: "discarded",
          turnNumber: null,
        },
      ]);
      expect(terminal.turns).toEqual([
        expect.objectContaining({
          response: "visible",
          status: "interrupted",
          finishedAt: expect.any(String),
          stopReason: null,
        }),
      ]);
      expect((await lines.next()).done).toBe(true);
      expect(await done).toEqual(ok);
      const changes = [];
      let line: Awaited<ReturnType<typeof replay.next>>;
      do {
        line = await replay.next();
        changes.push(line);
      } while (line.type !== "session");
      expect(changes.filter((l) => l.type === "event")).toEqual(
        expect.arrayContaining(
          [null, 1].map((turn) =>
            expect.objectContaining({
              turn,
              index: 0,
              event: expect.objectContaining({
                outcome: "cancelled",
                decidedBy: "runner",
                decidedAt: expect.any(String),
              }),
            }),
          ),
        ),
      );
      expect(line.status).toBe("interrupted");
      expect(replay.state).toEqual(terminal);
      expect((await deltas.lines.next()).done).toBe(true);
      expect(await deltas.done).toEqual(ok);
    } finally {
      owner.kill();
      await owner.exited;
    }
  },
  scaled(10_000),
);

test("invalid IDs, malformed complete records and journal file errors fail cleanly", async () => {
  const session = await startSession("grok", ".", "owner");
  const invalid = await once(["turns", "../other"]);
  expect(invalid.out).toBe("");
  expect(invalid.status).toEqual({
    code: 1,
    err: expect.stringContaining("selected scope"),
  });
  await mkdir(directory(), { recursive: true });
  await writeFile(journal(session.id), "private content not JSON\n");
  const args = ["turns", session.id, "--all"];
  const foreign = await once(["turns", session.id, "--watch"], "other");
  expect(foreign.out).toBe("");
  expect(foreign.status).toEqual({
    code: 1,
    err: expect.stringContaining("selected scope"),
  });
  const malformed = await once(args);
  expect(malformed.out).toBe("");
  expect(malformed.status).toEqual({
    code: 1,
    err: "taube: Invalid record in the selected turn journal.\n",
  });
  await rm(journal(session.id));
  await mkdir(journal(session.id));
  const unreadable = await once(args);
  expect(unreadable.out).toBe("");
  expect(unreadable.status).toEqual({ code: 1, err: expect.any(String) });
});

test("a downstream pipe closing during watch releases the CLI", async () => {
  const session = await startSession("grok", ".", "owner");
  await mkdir(directory(), { recursive: true });
  await writeFile(journal(session.id), ndjson(start(1, "live")));
  const { lines, child, done } = run(["turns", session.id, "--watch"]);
  expect((await lines.next()).done).toBe(false);
  child.stdout.destroy();
  await appendFile(journal(session.id), ndjson(text(1, "next")));
  expect(await done).toEqual(ok);
});

test("turns resolves the latest linked run in the alias caller and project", async () => {
  const caller = {
    source: "provided",
    host: "grok",
    conversationId: "reviewer",
  } as const;
  const dispatcherProject = resolve(import.meta.dir, "..");
  const aliasOptions = {
    requestId: "review",
    requestIdScope: "caller-project",
    caller,
  } as const;
  const root = await startSession("grok", ".", "owner", undefined, {
    ...aliasOptions,
    dispatcherProject,
  });
  await root.attach("acp-review");
  await root.finish("completed", 0);
  const latest = await startSession("grok", ".", "owner", undefined, {
    caller,
    dispatcherProject,
    resumedFromSessionId: root.id,
  });
  await latest.attach("acp-review");
  await latest.finish("completed", 0);
  const otherProject = await startSession("grok", ".", "owner", undefined, {
    ...aliasOptions,
    dispatcherProject: home,
  });
  await otherProject.finish("completed", 0);

  const args = [
    "turns",
    "--alias",
    "review",
    "--caller-harness",
    "grok",
    "--caller-session-id",
    "reviewer",
  ];
  const result = await once(args);
  expect(result.status).toEqual(ok);
  expect(JSON.parse(result.out).sessionId).toBe(latest.id);
  const wrongDispatcher = await once([...args, "--dispatcher", "other"]);
  expect(wrongDispatcher.status).toMatchObject({ code: 1 });
  expect(wrongDispatcher.status).toHaveProperty(
    "err",
    expect.stringContaining("selected scope"),
  );
  const failed = await startSession("grok", ".", "owner", undefined, {
    caller,
    dispatcherProject,
    resumedFromSessionId: latest.id,
  });
  await failed.finish("failed", 1);
  const waited = await once(["wait", ...args.slice(1)]);
  expect(waited.status).toEqual(ok);
  expect(JSON.parse(waited.out).sessions).toMatchObject([
    { id: failed.id, status: "failed", acpSessionId: null },
  ]);
});

test("CLI reference documents timeline, queue and timing fields", async () => {
  const reference = await Bun.file(
    new URL(
      "../plugins/taube/skills/taube-docs/references/cli.md",
      import.meta.url,
    ),
  ).text();
  for (const field of [
    "events",
    "runEvents",
    "messages[].prompt",
    "messages[].queuedAt",
    "selection.confirmedAt",
    "timing",
    "firstOutputAt",
    "permissionWaitMs",
    "snapshot",
    "turn",
    "turn_update",
    "event",
    "text",
    "turn_end",
    "message",
    "session",
    "responseAppend",
    "seq",
    "queueWaitMs",
  ])
    expect(reference).toContain(`\`${field}\``);
});

function permission(number: number) {
  return {
    type: "permission",
    number,
    requestId: "request",
    at: start(1, "").startedAt,
    outcome: "pending",
    decidedBy: null,
    decidedAt: null,
  };
}

type Json = ReturnType<typeof JSON.parse>;

function applyText(state: Json, data: Json, turn: Json) {
  if (data.index !== null) {
    turn.events ??= [];
    if (data.at !== undefined)
      turn.events[data.index] = { type: "text", at: data.at, text: "" };
    turn.events[data.index].text += data.append;
  }
  turn.response += data.responseAppend;
  return state;
}

function applyMessage(state: Json, data: Json) {
  state.messages ??= [];
  const index = state.messages.findIndex(
    (m: { messageId: string }) => m.messageId === data.message.messageId,
  );
  state.messages[index === -1 ? state.messages.length : index] = data.message;
  return state;
}

// Each wire operation returns the next state; "turn" is the delta's turn.
const deltaOperations = new Map<
  string,
  (state: Json, data: Json, turn: Json) => Json
>([
  ["snapshot", (_state, data) => data],
  [
    "turn",
    (state, data) => {
      state.turns.push({
        ...data.turn,
        firstOutputAt: null,
        omittedEvents: 0,
        response: "",
        finishedAt: null,
        stopReason: null,
      });
      return state;
    },
  ],
  [
    "turn_update",
    (state, data, turn) => {
      Object.assign(turn, data.fields);
      return state;
    },
  ],
  [
    "turn_end",
    (state, data) => {
      const { turn: number, ...fields } = data;
      Object.assign(state.turns[number - 1], fields);
      return state;
    },
  ],
  [
    "event",
    (state, data, turn) => {
      const owner = data.turn === null ? state : turn;
      const key = data.turn === null ? "runEvents" : "events";
      owner[key] ??= [];
      owner[key][data.index] = data.event;
      return state;
    },
  ],
  ["text", applyText],
  ["message", applyMessage],
  [
    "session",
    (state, data) => {
      state.available = data.available;
      if (data.permissionPending) state.permissionPending = true;
      else delete state.permissionPending;
      return state;
    },
  ],
]);

// Apply the documented wire operations independently of the journal reader.
function deltaReader(stream: ReturnType<typeof launch>) {
  let seq = 0;
  let state: Json;
  return {
    get state() {
      return state;
    },
    async next() {
      const line = await stream.next();
      const { seq: actual, type, ...data } = line;
      expect(actual).toBe(seq++);
      const turn = state?.turns[data.turn - 1];
      const apply = deltaOperations.get(type);
      if (!apply) throw new Error("Unexpected delta type");
      state = apply(state, data, turn);
      return line;
    },
  };
}

test("delta replay matches snapshots after permission clearance and turn completion", async () => {
  const session = await startSession("grok", ".", "owner");
  await session.setPermissionPending(true);
  await rm(directory(), { recursive: true, force: true });
  const args = ["turns", session.id];
  const stream = run([...args, "--watch", "--deltas"]);
  const replay = deltaReader(stream);
  expect(await replay.next()).toMatchObject({
    type: "snapshot",
    available: false,
    permissionPending: true,
  });
  await mkdir(directory());
  const at = start(1, "").startedAt;
  const messageId = randomUUID();
  const tool = {
    type: "tool",
    number: 2,
    at,
    startedAt: at,
    toolCallId: "tool",
    status: "in_progress",
  };
  await writeFile(
    journal(session.id),
    ndjson(
      { type: "selection", number: 0, at, model: { from: null, to: "model" } },
      start(1, "old"),
      text(1, "legacy"),
      end(1),
      { type: "queued", messageId, prompt: "follow", queuedAt: at },
      { ...start(2, "follow"), messageId },
      permission(2),
      {
        ...permission(2),
        outcome: "selected",
        decidedBy: "caller",
        decidedAt: at,
      },
      tool,
      { ...tool, status: "completed", finishedAt: at },
      { ...text(2, "abc"), at, messageKey: "a" },
      { ...text(2, "def"), at, messageKey: "a" },
      { ...text(2, "next"), at, messageKey: "b" },
      { type: "omitted", number: 2 },
    ),
  );
  let line: Awaited<ReturnType<typeof replay.next>>;
  do {
    line = await replay.next();
    if (line.type === "text" && line.turn === 1)
      expect(line).toEqual({
        type: "text",
        seq: line.seq,
        turn: 1,
        index: null,
        responseAppend: "legacy",
      });
  } while (line.type !== "session");
  expect(replay.state).toEqual(JSON.parse((await once(args)).out));
  await session.setPermissionPending(false);
  expect(await replay.next()).toEqual({
    type: "session",
    seq: line.seq + 1,
    available: true,
    status: "running",
  });
  expect(replay.state).toEqual(JSON.parse((await once(args)).out));
  await appendFile(
    journal(session.id),
    ndjson(
      { ...permission(2), requestId: "unanswered" },
      { ...end(2), finalResponse: "next", reportedModel: "model" },
    ),
  );
  do {
    line = await replay.next();
  } while (line.type !== "turn_end");
  expect(replay.state.turns[1].events.at(-1)).toMatchObject({
    outcome: "cancelled",
    decidedBy: "runner",
    decidedAt: end(2).finishedAt,
  });
  await session.finish("completed", 0);
  expect(await replay.next()).toMatchObject({
    type: "session",
    status: "completed",
  });
  expect((await stream.lines.next()).done).toBe(true);
  expect(await stream.done).toEqual(ok);
  expect(replay.state).toEqual(JSON.parse((await once(args)).out));
});

test("delta bytes grow linearly across 10 and 100 observed chunks", async () => {
  async function measure(count: number) {
    const session = await startSession("grok", ".", "owner");
    const path = journal(session.id);
    await mkdir(directory(), { recursive: true });
    await writeFile(path, ndjson(start(1, "measure")));
    const stream = run(["turns", session.id, "--watch", "--deltas"]);
    let bytes = 0;
    async function read() {
      const item = await stream.lines.next();
      if (item.done) throw new Error("Unexpected EOF");
      bytes += Buffer.byteLength(item.value) + 1;
      return JSON.parse(item.value);
    }
    expect((await read()).type).toBe("snapshot");
    const chunk = "x".repeat(512);
    for (let i = 0; i < count; i++) {
      await appendFile(
        path,
        ndjson({ ...text(1, chunk), at: start(1, "").startedAt }),
      );
      let line = await read();
      if (line.type === "turn_update") line = await read();
      expect(line).toMatchObject({
        type: "text",
        index: 0,
        append: chunk,
        responseAppend: chunk,
      });
    }
    await session.finish("completed", 0);
    expect((await read()).type).toBe("turn_end");
    expect((await read()).status).toBe("completed");
    expect((await stream.lines.next()).done).toBe(true);
    expect(await stream.done).toEqual(ok);
    return bytes;
  }
  const short = await measure(10);
  expect(await measure(100)).toBeLessThanOrEqual(10 * short);
});
