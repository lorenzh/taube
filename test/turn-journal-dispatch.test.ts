import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sendSessionMessage } from "../src/session-channel.ts";
import { listSessions } from "../src/sessions.ts";
import { waitForSessions } from "../src/sessions-wait.ts";
import {
  readLatestFinalResponse,
  readLatestResponse,
  turnHistory,
} from "../src/turn-history.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { unavailableCallerTools } from "./fixtures/caller-tools.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const node = Bun.which("node") ?? "node";
const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/agent.ts");
const barrierPeer = resolve(import.meta.dir, "fixtures/turn-journal-peer.ts");
let home: string;
let previousHome: string | undefined;
let child: ReturnType<typeof Bun.spawn> | undefined;
let outputRead: Promise<readonly [number, string, string]> | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-journal-dispatch-"));
  previousHome = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
});
afterEach(async () => {
  if (child && child.exitCode === null && !child.signalCode)
    child.kill("SIGTERM");
  await outputRead;
  outputRead = undefined;
  child = undefined;
  if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

async function dispatch(
  prompt: string,
  output = "json",
  fixture = peer,
  flags: string[] = [],
  nodeFlags: string[] = [],
) {
  await writeFile(
    join(home, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv: [process.execPath, fixture, "codex"] } },
    }),
  );
  const stdout = Bun.file(join(home, "stdout"));
  const stderr = Bun.file(join(home, "stderr"));
  const processHandle = Bun.spawn(
    [
      node,
      ...nodeFlags,
      "--experimental-strip-types",
      cli,
      "dispatch",
      "codex",
      "--output",
      output,
      "--prompt",
      prompt,
      ...flags,
    ],
    {
      cwd: home,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        TAUBE_DISPATCHER: undefined,
        TAUBE_DEBUG: undefined,
        LOSOFT_TAUBE_HOME: home,
      },
      stdin: "ignore",
      stdout,
      stderr,
      timeout: scaled(10000),
    },
  );
  child = processHandle;
  outputRead = processHandle.exited.then(
    async (code) => [code, await stdout.text(), await stderr.text()] as const,
  );
  return outputRead;
}

async function journalText(id: string) {
  return readFile(join(home, "turns", `${id}.ndjson`), "utf8");
}
async function sendTracked(id: string, text: string) {
  const messageId = await sendSessionMessage(id, text);
  if (!messageId) throw new Error("Missing message ID in queue receipt");
  return messageId;
}
async function snapshot() {
  const [session] = await listSessions();
  for await (const history of turnHistory(session, {
    watch: false,
    signal: new AbortController().signal,
  }))
    return history;
  throw new Error("Missing session history");
}
// The record becomes readable before the run publishes tool availability, so a
// snapshot taken right after the first output can still precede that write.
async function snapshotWithCallerTools() {
  const deadline = Date.now() + 6000;
  for (;;) {
    const history = await snapshot();
    if (history.callerTools || Date.now() >= deadline) return history;
    await Bun.sleep(20);
  }
}
async function waitForText(text: string) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null)
      throw new Error(
        `Dispatch exited before live text: ${(await outputRead)?.[2]}`,
      );
    const names = await readdir(join(home, "turns")).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    for (const name of names) {
      const id = name.replace(/\.ndjson$/, "");
      if ((await journalText(id)).includes(text)) return id;
    }
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for live journal text");
}
function entries(content: string) {
  expect(content.endsWith("\n")).toBe(true);
  return content
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("interrupt after usage retains the active turn model", async () => {
  const run = dispatch("hold after usage");
  await waitForText("observed usage");
  expect((await listSessions())[0]).not.toHaveProperty("reportedModelSource");
  child?.kill("SIGINT");
  const [code, out] = await run;
  expect(code).toBe(130);
  const report = {
    reportedModelSource: "adapter",
    reportedModel: "concrete-1",
    status: "interrupted",
  };
  expect(JSON.parse(out)).toMatchObject(report);
  expect((await listSessions())[0]).toMatchObject(report);
  expect((await snapshot()).turns[0].reportedModel).toBe("concrete-1");
});

test.each(["ids", "cancel ids", "chunk ids"])(
  "history separates messages and preserves final selection (%s)",
  async (followUp) => {
    const result = dispatch("phases", "json", barrierPeer, [
      "--result-file",
      "answer",
    ]);
    const id = await waitForText("α");
    expect(await readLatestFinalResponse(id)).toBeNull();
    const messageId = await sendTracked(id, followUp);
    const waiting = waitForSessions({
      dispatcher: null,
      ids: [id],
      requestIds: [],
      includeResult: true,
      timeout: "6000",
    });
    await writeFile(join(home, "release"), "");
    const [code, out] = await result;
    expect(code).toBe(followUp === "cancel ids" ? 130 : 0);
    const [session] = (await waiting).sessions;
    expect(session.turnNumber).toBe(2);
    if (followUp === "ids")
      expect(session.result).toEqual({
        turnNumber: 2,
        source: "final",
        text: "  α🌿2\n",
      });
    const turns = (await snapshot()).turns;
    const first = "  α🌿1\n";
    const second = "  α🌿2\n";
    expect(JSON.parse(out).reportedModelSource).toBe(
      followUp === "chunk ids" ? "unavailable" : "adapter",
    );
    expect(JSON.parse(out).reportedModel).toBe(
      followUp === "chunk ids" ? undefined : "model-2",
    );
    expect(turns[0]).toMatchObject({
      reportedModel: "model-1",
      response: `progress\n\n${first}\n\ntrailing commentary`,
      finalResponse: first,
    });
    expect(turns[1]).toMatchObject({
      messageId,
      response:
        followUp === "chunk ids" ? "plain text" : `progress\n\n${second}`,
    });
    const envelope = JSON.parse(out);
    expect(await journalText(id)).not.toContain("nested");
    expect(envelope.text).toBe(
      `progress${first}trailing commentary\n` +
        (followUp === "chunk ids" ? "plain text" : `progress${second}nested`),
    );
    expect(await readLatestResponse(id)).toBe(turns[1].response);
    expect(await readLatestFinalResponse({ id })).toBe(
      followUp === "ids" ? second : null,
    );
    expect(turns[1].finalResponse).toBe(
      followUp === "ids" ? second : undefined,
    );
    expect(envelope.finalResponse).toBe(turns[1].finalResponse);
    expect(envelope.resultFileSource).toBe(
      followUp === "ids" ? "final" : "transcript",
    );
    expect(await Bun.file(envelope.resultFile).text()).toBe(
      turns[1].finalResponse ?? turns[1].response,
    );
  },
  scaled(12000),
);

test(
  "the prompt reply closes capture before the SDK promise resumes",
  async () => {
    const preload = resolve(import.meta.dir, "fixtures/delay-prompt-reply.mjs");
    const result = dispatch(
      "phases",
      "json",
      barrierPeer,
      [],
      ["--import", preload],
    );
    const id = await waitForText("α");
    const messageId = await sendTracked(id, "ids");
    await writeFile(join(home, "release"), "");
    const [code, out, err] = await result;
    expect(code, err).toBe(0);
    expect(JSON.parse(out).finalResponse).toBe("  α🌿2\n");
    expect(JSON.parse(out).text).not.toContain("outside the prompt");
    expect(await journalText(id)).not.toContain("outside the prompt");
    expect((await snapshot()).turns).toMatchObject([
      { response: "progress\n\n  α🌿1\n\n\ntrailing commentary" },
      { messageId, response: "progress\n\n  α🌿2\n" },
    ]);
  },
  scaled(12000),
);

test(
  "a chunk arriving with the prompt reply in one read still joins its turn",
  async () => {
    const [code, out, err] = await dispatch("burst", "json", barrierPeer);
    expect(code, err).toBe(0);
    const envelope = JSON.parse(out);
    expect(envelope.text).toBe("burst 🌊\n");
    expect(envelope.timing.firstOutputAt).toEqual(expect.any(String));
    const [session] = await listSessions();
    expect((await snapshot()).turns).toMatchObject([
      { number: 1, response: "burst 🌊\n" },
    ]);
    expect(await journalText(session.id)).toContain("burst");
  },
  scaled(12000),
);

test.each(["text", "json"])(
  "%s dispatch records only delivered prompts and visible chunks before wait returns",
  async (output) => {
    const first = "  initial 🌳\r\n ";
    const second = '\n"follow-up" 雨\t';
    const result = dispatch(first, output, barrierPeer);
    const id = await waitForText("α");
    const live = await journalText(id);
    expect(entries(live)).toEqual([
      ...[false, null, true].map((promptDelivered) => ({
        type: "delivery",
        promptDelivered,
      })),
      {
        type: "start",
        number: 1,
        startedAt: expect.any(String),
        prompt: first,
      },
      expect.objectContaining({
        type: "tool",
        toolCallId: "tool",
        finishedAt: null,
      }),
      { type: "text", at: expect.any(String), number: 1, text: "α\r\n" },
    ]);
    const deliveredId = await sendTracked(id, second);
    const abandonedId = await sendTracked(id, "abandoned");
    const queueRecords = [deliveredId, abandonedId].map((messageId, i) => ({
      prompt: i === 0 ? second : "abandoned",
      queuedAt: expect.any(String),
      type: "queued",
      promptDelivered: false,
      messageId,
    }));
    expect(entries(await journalText(id))).toEqual([
      ...entries(live),
      ...queueRecords,
    ]);
    const waiting = waitForSessions({
      dispatcher: null,
      ids: [id],
      requestIds: [],
      timeout: "6000",
    });
    await writeFile(join(home, "release"), "");
    const {
      sessions: [session],
    } = await waiting;
    expect(session.status).toBe("failed");
    expect(session.turnNumber).toBe(2);
    expect(JSON.stringify(session)).not.toContain("initial");
    const lines = entries(await journalText(id));
    expect(
      lines.filter((line) => !["text", "tool", "delivery"].includes(line.type)),
    ).toEqual([
      {
        type: "start",
        number: 1,
        startedAt: expect.any(String),
        prompt: first,
      },
      ...queueRecords,
      {
        type: "end",
        number: 1,
        finishedAt: expect.any(String),
        status: "completed",
        stopReason: "end_turn",
      },
      { type: "sending", messageId: deliveredId },
      {
        type: "start",
        number: 2,
        startedAt: expect.any(String),
        prompt: second,
        messageId: deliveredId,
      },
      {
        type: "end",
        number: 2,
        finishedAt: expect.any(String),
        status: "failed",
        stopReason: "max_tokens",
      },
    ]);
    const turns = (await snapshot()).turns;
    const queued = lines.find((line) => line.messageId === deliveredId);
    expect(session.timing).toEqual({
      firstOutputAt: turns[0].firstOutputAt,
      permissionWaitMs: 0,
      slotWaitMs: 0,
      queueWaitMs: Date.parse(turns[1].startedAt) - Date.parse(queued.queuedAt),
    });
    expect(turns[0].firstOutputAt).toBe(
      lines.find((line) => line.type === "tool").at,
    );
    const replies = [1, 2].map((n) =>
      lines
        .filter((line) => line.number === n && line.type === "text")
        .map((line) => line.text)
        .join(""),
    );
    expect(replies).toEqual([`α\r\n${first}`, `α\r\n${second}`]);
    const [code, out, err] = await result;
    expect(code).toBe(1);
    if (output === "json")
      expect(JSON.parse(out)).toMatchObject({
        startedAt: session.startedAt,
        finishedAt: session.finishedAt,
        timing: session.timing,
      });
    expect(output === "json" ? JSON.parse(out).text : out).toBe(
      replies.join("\n"),
    );
    expect(err).toContain("target stopped with max_tokens");
    expect(err).not.toContain("private stderr");
  },
  scaled(12000),
);

test.each([
  ["cancelled", "partial", "interrupted", "cancelled"],
  ["close stdout during a turn", "partial", "failed", null],
  ["permission", "", "failed", "end_turn"],
] as const)(
  "records the terminal outcome of %s",
  async (prompt, text, status, stopReason) => {
    const [, out] = await dispatch(prompt, "json", peer, [
      "--result-file",
      "answer",
    ]);
    const envelope = JSON.parse(out);
    expect(envelope).toMatchObject({
      text,
      status,
      resultFile: join(home, "answer"),
      resultFileSource: "transcript",
    });
    expect(await Bun.file(envelope.resultFile).text()).toBe(text);
    const lines = entries(await journalText(envelope.sessionId));
    expect(lines.find((entry) => entry.type === "start")).toMatchObject({
      type: "start",
      number: 1,
      prompt,
    });
    expect(
      lines
        .slice(1, -1)
        .map((line) => line.text)
        .join(""),
    ).toBe(text);
    expect(lines.at(-1)).toMatchObject({
      type: "end",
      number: 1,
      status,
      stopReason,
    });
  },
);

test("pre-prompt failure records only the undelivered opening prompt", async () => {
  await Bun.write(join(home, "answer"), "keep");
  const [code, out, err] = await dispatch("never delivered", "json", peer, [
    "--result-file",
    "answer",
    "--model",
    "missing",
  ]);
  expect(code).toBe(1);
  if (!out) throw new Error(err || "CLI exited with empty stdout and stderr");
  expect(entries(await journalText(JSON.parse(out).sessionId))).toEqual([
    { type: "delivery", promptDelivered: false },
  ]);
  expect(JSON.parse(out).promptDelivered).toBe(false);
  expect(JSON.parse(out).resultFile).toBeNull();
  expect(await Bun.file(join(home, "answer")).text()).toBe("keep");
});

test(
  "permission denial during setup discards a follow-up queued before any turn",
  async () => {
    await writeFile(join(home, "permission-before-first-prompt"), "");
    const result = dispatch("initial", "json", barrierPeer, [
      "--allow",
      "edit",
    ]);
    const id = await waitForText("");
    const messageId = await sendTracked(id, "early follow-up");
    expect(await snapshotWithCallerTools()).toEqual({
      sessionId: id,
      available: true,
      // The run publishes availability before it opens the ACP session, so a
      // queued follow-up already sees it.
      callerTools: unavailableCallerTools("unverified_profile"),
      turns: [],
      messages: [
        {
          messageId,
          prompt: "early follow-up",
          promptDelivered: false,
          queuedAt: expect.any(String),
          status: "queued",
          turnNumber: null,
        },
      ],
    });
    await writeFile(join(home, "release"), "");
    const [code, , err] = await result;
    expect(code).toBe(1);
    expect(err).toContain("requested permission");
    expect((await listSessions())[0]).not.toHaveProperty("lastActivityAt");
    expect(await snapshot()).toEqual({
      sessionId: id,
      available: true,
      callerTools: unavailableCallerTools("unverified_profile"),
      turns: [],
      runEvents: [
        expect.objectContaining({
          type: "permission",
          outcome: "denied",
          decidedBy: "deny",
          expiresAt: null,
          at: expect.any(String),
          decidedAt: expect.any(String),
        }),
      ],
      messages: [
        {
          messageId,
          prompt: "early follow-up",
          promptDelivered: false,
          queuedAt: expect.any(String),
          status: "discarded",
          turnNumber: null,
        },
      ],
    });
  },
  scaled(12000),
);

test(
  "a queued prompt that cannot be written to the adapter has no turn",
  async () => {
    const result = dispatch("close input", "json", barrierPeer);
    const id = await waitForText("α");
    const messageId = await sendTracked(id, "undeliverable");
    await writeFile(join(home, "release"), "");
    const [code] = await result;
    expect(code).not.toBe(0);
    const lines = entries(await journalText(id));
    expect(
      lines.filter((line) => line.type === "start").map((line) => line.prompt),
    ).toEqual(["close input"]);
    expect(lines.at(-1)).toEqual({
      type: "delivery",
      messageId,
      promptDelivered: null,
    });
    expect(lines.at(-2)).toEqual({ type: "sending", messageId });
    expect(lines.at(-3)).toMatchObject({
      type: "end",
      number: 1,
      stopReason: "end_turn",
    });
    expect((await snapshot()).messages).toEqual([
      {
        messageId,
        prompt: "undeliverable",
        promptDelivered: null,
        queuedAt: expect.any(String),
        status: "discarded",
        turnNumber: null,
      },
    ]);
  },
  scaled(12000),
);

test.each(["SIGTERM", "SIGKILL"] as const)(
  "%s preserves live partial text",
  async (signal) => {
    const result = dispatch("wait");
    const id = await waitForText('"ready"');
    child?.kill(signal);
    await result;
    expect((await listSessions())[0].promptDelivered).toBe(true);
    const lines = entries(await journalText(id)).filter(
      (entry) => entry.type !== "delivery",
    );
    expect(lines[1]).toEqual({
      type: "text",
      at: expect.any(String),
      number: 1,
      text: "ready",
    });
    if (signal === "SIGKILL") expect(lines).toHaveLength(2);
    else
      expect(lines[2]).toMatchObject({
        type: "end",
        status: "interrupted",
        stopReason: "cancelled",
      });
    const waiting = await waitForSessions({
      dispatcher: null,
      ids: [id],
      requestIds: [],
      includeResponse: true,
    });
    expect(waiting.sessions).toMatchObject([
      { id, status: "interrupted", response: "ready" },
    ]);
  },
  scaled(12000),
);

test(
  "adapter withdrawal replaces the pending permission in place",
  async () => {
    const running = dispatch("withdraw permission", "json", peer, [
      "--permission-mode",
      "caller",
    ]);
    await waitForText('"pending"');
    const before = (await snapshot()).turns[0].events;
    expect(before).toMatchObject([
      {
        type: "permission",
        requestId: expect.any(String),
        expiresAt: expect.any(String),
        outcome: "pending",
        decidedAt: null,
      },
    ]);
    await writeFile(join(home, "withdraw"), "");
    await running;
    const after = (await snapshot()).turns[0].events;
    expect(after?.[0]).toMatchObject({
      ...before?.[0],
      outcome: "cancelled",
      decidedBy: "adapter",
      decidedAt: expect.any(String),
    });
  },
  scaled(12000),
);

test("between-turn selection belongs to the next delivered prompt", async () => {
  const running = dispatch("between turns");
  const id = await waitForText('"ready"');
  await sendTracked(id, "next");
  await writeFile(join(home, "release"), "");
  expect((await running)[0]).toBe(0);
  const [first, second] = (await snapshot()).turns;
  expect(first.events?.map((e) => e.type)).toEqual(["text"]);
  expect(second.events?.[0]).toMatchObject({
    type: "selection",
    effort: { from: "low", to: "high" },
  });
  const change = second.events?.[0];
  expect(change?.type === "selection" && change.at <= second.startedAt).toBe(
    true,
  );
});

test("tool and permission names and descriptions exclude private adapter data", async () => {
  const [, out] = await dispatch("permission by id");
  const journal = await journalText(JSON.parse(out).sessionId);
  expect(journal).not.toContain("PRIVATE");
  const events = (await snapshot()).turns[0].events;
  const decision = events?.find((e) => e.type === "permission");
  if (!decision?.decidedAt) throw new Error("Missing permission decision");
  expect((await listSessions())[0].lastActivityAt).toBe(decision.decidedAt);
  expect(events).toMatchObject([
    { type: "tool", toolName: "Bash", title: "Bash" },
    { type: "tool", toolName: "Read" },
    {
      type: "permission",
      toolName: "Bash",
      description: "Bash",
      expiresAt: null,
      outcome: "denied",
    },
  ]);
});

test.each([true, false])(
  "setup events keep their session and arrival order (delivered %s)",
  async (delivered) => {
    await writeFile(join(home, "early-events"), "");
    await writeFile(join(home, "release"), "");
    const [code, out] = await dispatch(
      "test",
      "json",
      barrierPeer,
      delivered ? [] : ["--model", "unsupported"],
    );
    expect(code).toBe(delivered ? 0 : 1);
    const history = await snapshot();
    const events = delivered ? history.turns[0].events : history.runEvents;
    expect(events?.slice(0, 3)).toMatchObject([
      { type: "text", text: "before" },
      { type: "tool", toolCallId: "early", toolName: "Read" },
      { type: "text", text: "after" },
    ]);
    expect(JSON.stringify(history)).not.toContain("foreign");
    const first = events?.[0];
    expect(JSON.parse(out).timing.firstOutputAt).toBe(
      delivered && first?.type === "text" ? first.at : null,
    );
    if (!delivered) expect(history.turns).toEqual([]);
  },
);

// The Claude adapter streams a Bash call: its first event has no input, and
// each refinement resends only what changed, so it omits the kind and title.
const [startBash, refineBash, completeBash] = [
  {
    sessionUpdate: "tool_call",
    toolCallId: "bash",
    kind: "execute",
    title: "Bash",
    status: "pending",
    rawInput: {},
    _meta: { claudeCode: { toolName: "Bash" } },
  },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: "bash",
    rawInput: { command: "bun test" },
  },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: "bash",
    status: "completed",
  },
];
// Permission tracking forgets a call at the first prompt, at completion and
// after 128 other open calls. The journal still knows the call's kind.
const openReads = Array.from({ length: 128 }, (_, index) => ({
  sessionUpdate: "tool_call",
  toolCallId: `read${index}`,
  kind: "read",
  title: "Read",
  status: "pending",
}));

test.each([
  ["in a turn", { turn: [startBash, refineBash, completeBash] }],
  ["before the prompt", { early: [startBash, refineBash, completeBash] }],
  [
    "across the first prompt",
    { early: [startBash], turn: [refineBash, completeBash] },
  ],
  ["after completion", { turn: [startBash, completeBash, refineBash] }],
  [
    "after 128 other open calls",
    { turn: [startBash, ...openReads, refineBash, completeBash] },
  ],
])(
  "a streamed tool call refined %s takes its command from the sparse update",
  async (_, updates) => {
    await writeFile(join(home, "updates.json"), JSON.stringify(updates));
    const [code, , err] = await dispatch("updates", "json", barrierPeer);
    expect(code, err).toBe(0);
    const [session] = await listSessions();
    if ("turn" in updates)
      expect(session.lastActivityAt).toEqual(expect.any(String));
    else expect(session).not.toHaveProperty("lastActivityAt");
    expect((await snapshot()).turns[0].events?.[0]).toMatchObject({
      type: "tool",
      toolCallId: "bash",
      kind: "execute",
      toolName: "Bash",
      title: "bun test",
      status: "completed",
    });
  },
);

// A later update changes the kind; the path of a sparse update after
// completion must be read with that kind, not the first one.
const readKind = {
  sessionUpdate: "tool_call_update",
  toolCallId: "bash",
  kind: "read",
};
const readPath = {
  sessionUpdate: "tool_call_update",
  toolCallId: "bash",
  rawInput: { file_path: "README.md" },
};

test.each([
  ["in a turn", { turn: [startBash, readKind, completeBash, readPath] }],
  [
    "before the prompt",
    { early: [startBash, readKind, completeBash, readPath] },
  ],
  [
    "across the first prompt",
    { early: [startBash, readKind], turn: [completeBash, readPath] },
  ],
])(
  "a sparse update %s uses the call's latest explicit kind",
  async (_, updates) => {
    await writeFile(join(home, "updates.json"), JSON.stringify(updates));
    const [code, , err] = await dispatch("updates", "json", barrierPeer);
    expect(code, err).toBe(0);
    expect((await snapshot()).turns[0].events).toMatchObject([
      {
        toolCallId: "bash",
        kind: "execute",
        title: "README.md",
        status: "completed",
      },
    ]);
  },
);

const testAllowance = "execute:node --test*";
async function requestAllowance(
  scenario: object,
  mode = "deny",
  spec = testAllowance,
) {
  await writeFile(join(home, "allowance.json"), JSON.stringify(scenario));
  return dispatch("allowance", "json", barrierPeer, [
    "--permission-mode",
    mode,
    "--allow",
    spec,
  ]);
}

test("deny selects the first allow_once and journals the matching allowance", async () => {
  const [code, out, err] = await requestAllowance({
    call: { rawInput: { command: "node --test suite.js", cwd: home } },
  });
  expect(code, err).toBe(0);
  expect(JSON.parse(JSON.parse(out).text)).toEqual({
    outcome: "selected",
    optionId: "1",
  });
  expect((await snapshot()).turns[0].events?.[0]).toMatchObject({
    outcome: "selected",
    decidedBy: "allowance",
    allowance: testAllowance,
    optionKind: "allow_once",
  });
});

test("bare kind selects allow_once without a command", async () => {
  const [code, , err] = await requestAllowance(
    { call: { kind: "read" } },
    "deny",
    "read",
  );
  expect(code, err).toBe(0);
});

test.each(["outside pattern", "only allow_always", "foreign session"])(
  "%s cancels with the allowance hint and keeps the command out of the record",
  async (reason) => {
    const command =
      reason === "outside pattern"
        ? "echo private-marker"
        : "node --test private-marker";
    const [code, out, err] = await requestAllowance({
      call: { rawInput: { command, cwd: home } },
      foreign: reason === "foreign session",
      ...(reason === "only allow_always" && { options: ["allow_always"] }),
    });
    expect(code).toBe(1);
    expect(
      err
        .trimEnd()
        .endsWith("Use --allow KIND[:PATTERN] or --permission-mode caller."),
    ).toBe(true);
    const result = JSON.parse(out);
    expect(
      result.error.endsWith(
        "Use --allow KIND[:PATTERN] or --permission-mode caller.",
      ),
    ).toBe(true);
    expect(
      await readFile(
        join(home, "sessions", `${result.sessionId}.json`),
        "utf8",
      ),
    ).not.toContain("private-marker");
  },
);

// The tool name the adapter presents for each identity case; other cases
// present the identity itself.
const presentedShellNames: Record<string, string> = {
  incomplete: "Bash",
  invalid: "bad name",
  conflict: "PowerShell",
};

for (const mode of ["deny", "caller"]) {
  test.each([
    "unnamed",
    "Bash",
    "PowerShell",
    "invalid",
    "conflict",
    "incomplete",
  ])(
    `${mode} checks Claude shell identity after presentation eviction (%s)`,
    async (identity) => {
      await writeFile(join(home, "claude-shell"), "");
      const allowed = identity === "unnamed" || identity === "Bash";
      const withdraw = mode === "caller" && !allowed;
      const toolCallId = identity === "incomplete" ? "x".repeat(257) : "test";
      const updates = [
        {
          toolCallId,
          ...(identity !== "unnamed" && {
            name: presentedShellNames[identity] ?? identity,
          }),
        },
        ...Array.from({ length: 130 }, (_, i) => ({ toolCallId: String(i) })),
      ];
      const run = requestAllowance(
        {
          updates,
          withdraw,
          call: {
            toolCallId,
            ...(identity === "conflict" && { name: "Bash" }),
            rawInput: { command: "node --test", timeout: 10000 },
          },
        },
        mode,
      );
      if (withdraw) {
        await waitForText('"pending"');
        await writeFile(join(home, "withdraw"), "");
      }
      const [code, , err] = await run;
      expect(code, err).toBe(allowed ? 0 : 1);
      expect(
        (await snapshot()).turns[0].events?.find(
          (e) => e.type === "permission",
        ),
      ).toMatchObject({
        decidedBy: allowed ? "allowance" : withdraw ? "adapter" : "deny",
      });
    },
  );
}

test.each([
  ["PowerShell", "execute:*", "deny"],
  ["1000 open", "execute:*", "deny"],
  ["1000 open", "execute", "allowance"],
])(
  "queued follow-up with %s and --allow %s",
  async (scenario, spec, decision) => {
    const full = scenario === "1000 open";
    const open = full
      ? Array.from({ length: 1000 }, (_, i) => ({ toolCallId: String(i) }))
      : [{ toolCallId: "test", name: "PowerShell", kind: "execute" }];
    await writeFile(join(home, "claude-shell"), "");
    await writeFile(
      join(home, "allowance.json"),
      JSON.stringify({
        open,
        updates: full
          ? [{ toolCallId: "test", name: "Bash", kind: "execute" }]
          : [],
        call: { rawInput: { command: "pwd" } },
      }),
    );
    const run = dispatch("open tools", "json", barrierPeer, ["--allow", spec]);
    const id = await waitForText("tools open");
    const messageId = await sendTracked(id, "allowance");
    await writeFile(join(home, "release"), "");
    const [code, , err] = await run;
    expect(code, err).toBe(decision === "deny" ? 1 : 0);
    const { turns } = await snapshot();
    expect(turns[1].messageId).toBe(messageId);
    expect(turns[1].events?.find((e) => e.type === "permission")).toMatchObject(
      {
        decidedBy: decision,
      },
    );
  },
);

async function limitsDispatch(scenario: string) {
  await writeFile(join(home, "tool-limits"), scenario);
  return dispatch("tools", "json", barrierPeer, ["--model", "chosen"]);
}

test.each(["capacity", "no-prompt"])(
  "1001 pre-prompt tools (%s)",
  async (scenario) => {
    const [code, , err] = await limitsDispatch(scenario);
    expect(code, err).toBe(scenario === "capacity" ? 0 : 1);
    expect((await listSessions())[0]).not.toHaveProperty("lastActivityAt");
    const history = await snapshot();
    if (scenario === "no-prompt") {
      expect(history.turns).toEqual([]);
      expect(history.runEvents).toHaveLength(1000);
    } else {
      expect(
        history.turns[0].events?.filter((e) => e.type === "tool"),
      ).toHaveLength(1000);
      expect(history.turns[0].omittedEvents).toBe(1);
    }
  },
);

test.each(["invalid-before", "invalid-after"])(
  "sole oversized tool leaves firstOutputAt unset (%s)",
  async (scenario) => {
    const [code, out, err] = await limitsDispatch(scenario);
    expect(code, err).toBe(0);
    expect(JSON.parse(out).timing.firstOutputAt).toBeNull();
    expect((await listSessions())[0]).not.toHaveProperty("lastActivityAt");
    expect((await snapshot()).turns[0]).toMatchObject({
      firstOutputAt: null,
      omittedEvents: 1,
    });
  },
);

test("a buffered omission separates text of the same message", async () => {
  const [code, , err] = await limitsDispatch("text-boundary");
  expect(code, err).toBe(0);
  const [turn] = (await snapshot()).turns;
  expect(turn.omittedEvents).toBe(32);
  expect(turn.events?.filter((e) => e.type === "text")).toMatchObject([
    { text: "A" },
    { text: "B" },
  ]);
});

test.each(["oversized", "capped"])(
  "ACP permission preserves only a valid id (%s)",
  async (scenario) => {
    const toolCallId = scenario === "oversized" ? "x".repeat(5000) : "1000";
    const updates =
      scenario === "oversized"
        ? [{ toolCallId }]
        : Array.from({ length: 1001 }, (_, i) => ({ toolCallId: String(i) }));
    const [code, , err] = await requestAllowance(
      { updates, call: { toolCallId, kind: "read" } },
      "deny",
      "read",
    );
    expect(code, err).toBe(0);
    const [turn] = (await snapshot()).turns;
    expect(turn.omittedEvents).toBe(1);
    const permission = turn.events?.find((e) => e.type === "permission");
    expect(permission).toBeDefined();
    if (scenario === "oversized")
      expect(permission).not.toHaveProperty("toolCallId");
    else expect(permission?.toolCallId).toBe(toolCallId);
  },
);

async function deliveryFixture(
  mode: string,
  prompt = "first",
  flags: string[] = [],
) {
  await writeFile(join(home, "delivery-test"), mode);
  const preload = resolve(
    import.meta.dir,
    "fixtures/prompt-delivery-barrier.mjs",
  );
  const result = dispatch(
    prompt,
    "json",
    barrierPeer,
    ["--request-id", "opening", ...flags],
    ["--import", preload],
  );
  return { result };
}

async function waitForMarker(name: string) {
  const marker = join(home, name);
  const deadline = Date.now() + 6000;
  while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);
  expect(existsSync(marker), (await readdir(home)).join(", ")).toBe(true);
}

test("a failed delivery sync aborts before any outbound prompt bytes", async () => {
  const { result } = await deliveryFixture("fail-sync");
  const [code, out, err] = await result;
  expect(code, err).toBe(1);
  expect(JSON.parse(out).error).toContain("fixture delivery sync failure");
  expect(await Bun.file(join(home, "prompt-write")).exists()).toBe(false);
});

test("a failed partial pipe write reports unknown in terminal JSON", async () => {
  const { result } = await deliveryFixture("reject-write");
  const [code, out, err] = await result;
  expect(code, err).toBe(1);
  expect(JSON.parse(out)).toMatchObject({
    promptDelivered: null,
    requestId: "opening",
  });
  expect((await listSessions())[0].promptDelivered).toBeNull();
});

test("SIGKILL during a partial pipe write preserves the synced unknown", async () => {
  const { result } = await deliveryFixture("partial");
  await waitForMarker("partial-write");
  child?.kill("SIGKILL");
  await result;
  const [session] = await listSessions();
  expect(session.promptDelivered).toBeNull();
  expect(entries(await journalText(session.id)).at(-1)).toEqual({
    type: "delivery",
    requestId: "opening",
    promptDelivered: null,
  });
});

test("SIGKILL between turns keeps the accepted message separate from the opening prompt", async () => {
  const { result } = await deliveryFixture("between");
  const id = await waitForText("α");
  const messageId = await sendTracked(id, "second");
  await writeFile(join(home, "release"), "");
  await waitForMarker("between-turns");
  child?.kill("SIGKILL");
  await result;
  expect((await listSessions())[0].promptDelivered).toBe(true);
  expect(await snapshot()).toMatchObject({
    turns: [{ number: 1, promptDelivered: true }],
    messages: [{ messageId, promptDelivered: false, turnNumber: null }],
  });
});

test("a peer that exits during initialize leaves an undelivered attempt", async () => {
  await writeFile(join(home, "exit-initialize"), "");
  const [code, out] = await dispatch("never sent", "json", barrierPeer);
  expect(code).toBe(23);
  expect(JSON.parse(out)).toMatchObject({
    promptDelivered: false,
    failure: { code: "adapter_exited", exitCode: 23 },
  });
  expect((await listSessions())[0].promptDelivered).toBe(false);
});

test("a matching peer reply confirms delivery before the pipe callback", async () => {
  const { result } = await deliveryFixture("peer-reply", "updates");
  try {
    await waitForText('"promptDelivered":true');
  } finally {
    child?.kill("SIGKILL");
    await result;
  }
  expect((await listSessions())[0].promptDelivered).toBe(true);
});

test("mode drift during the delivery barrier refuses the unwritten prompt", async () => {
  await writeFile(
    join(home, "updates.json"),
    JSON.stringify({
      modes: {
        currentModeId: "default",
        availableModes: ["default", "acceptEdits"].map((id) => ({
          id,
          name: id,
        })),
      },
      afterDeliverySync: [
        { sessionUpdate: "current_mode_update", currentModeId: "default" },
        { sessionUpdate: "usage_update", used: 1, size: 2 },
      ],
    }),
  );
  const { result } = await deliveryFixture("mode-change", "first", [
    "--accept-edits",
  ]);
  try {
    await waitForMarker("unknown-synced");
    // Seeing the subsequent usage update proves the runner processed the drift.
    const deadline = Date.now() + 6000;
    while (!(await listSessions())[0]?.contextWindow && Date.now() < deadline)
      await Bun.sleep(10);
    expect((await listSessions())[0].contextWindow).toEqual({
      used: 1,
      size: 2,
    });
  } finally {
    await writeFile(join(home, "release"), "");
  }
  const [code, out] = await result;
  expect(code).toBe(1);
  expect(JSON.parse(out)).toMatchObject({
    failure: { code: "mode_unconfirmed" },
    promptDelivered: false,
  });
  expect((await listSessions())[0].promptDelivered).toBe(false);
  expect(existsSync(join(home, "prompt-write"))).toBe(false);
  expect(
    entries(await journalText(JSON.parse(out).sessionId))
      .filter((e) => e.type === "delivery")
      .map((e) => e.promptDelivered),
  ).toEqual([false, null, false]);
});
