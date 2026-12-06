import { afterEach, beforeEach, expect, test } from "bun:test";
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
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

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
      timeout: 10000,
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

test.each(["ids", "cancel ids", "chunk ids"])(
  "history separates messages and preserves final selection (%s)",
  async (followUp) => {
    const result = dispatch("phases", "json", barrierPeer);
    const id = await waitForText("α");
    expect(await readLatestFinalResponse(id)).toBeNull();
    const messageId = await sendTracked(id, followUp);
    await writeFile(join(home, "release"), "");
    const [code, out] = await result;
    expect(code).toBe(followUp === "cancel ids" ? 130 : 0);
    const turns = (await snapshot()).turns;
    const first = "  α🌿1\n";
    const second = "  α🌿2\n";
    expect(turns[0]).toMatchObject({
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
  },
  12000,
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
      {
        type: "start",
        number: 1,
        startedAt: expect.any(String),
        prompt: first,
      },
      { type: "text", number: 1, text: "α\r\n" },
    ]);
    const deliveredId = await sendTracked(id, second);
    const abandonedId = await sendTracked(id, "abandoned");
    const queueRecords = [deliveredId, abandonedId].map((messageId) => ({
      type: "queued",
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
    expect(JSON.stringify(session)).not.toContain("initial");
    const lines = entries(await journalText(id));
    expect(lines.filter((line) => line.type !== "text")).toEqual([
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
    const replies = [1, 2].map((n) =>
      lines
        .filter((line) => line.number === n && line.type === "text")
        .map((line) => line.text)
        .join(""),
    );
    expect(replies).toEqual([`α\r\n${first}`, `α\r\n${second}`]);
    const [code, out, err] = await result;
    expect(code).toBe(1);
    expect(output === "json" ? JSON.parse(out).text : out).toBe(
      replies.join("\n"),
    );
    expect(err).toContain("target stopped with max_tokens");
    expect(err).not.toContain("private stderr");
  },
  12000,
);

test.each([
  ["cancelled", "partial", "interrupted", "cancelled"],
  ["close stdout during a turn", "partial", "failed", null],
  ["permission", "", "failed", "end_turn"],
] as const)(
  "records the terminal outcome of %s",
  async (prompt, text, status, stopReason) => {
    const [, out] = await dispatch(prompt);
    const envelope = JSON.parse(out);
    expect(envelope).toMatchObject({ text, status });
    const lines = entries(await journalText(envelope.sessionId));
    expect(lines[0]).toMatchObject({ type: "start", number: 1, prompt });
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

test("pre-prompt failure leaves an available empty journal", async () => {
  const [code, out, err] = await dispatch("never delivered", "json", peer, [
    "--model",
    "missing",
  ]);
  expect(code).toBe(1);
  if (!out) throw new Error(err || "CLI exited with empty stdout and stderr");
  expect(await journalText(JSON.parse(out).sessionId)).toBe("");
});

test("permission denial during setup discards a follow-up queued before any turn", async () => {
  await writeFile(join(home, "permission-before-first-prompt"), "");
  const result = dispatch("initial", "json", barrierPeer);
  const id = await waitForText("");
  const messageId = await sendTracked(id, "early follow-up");
  expect(await snapshot()).toEqual({
    sessionId: id,
    available: true,
    turns: [],
    messages: [{ messageId, status: "queued", turnNumber: null }],
  });
  await writeFile(join(home, "release"), "");
  const [code, , err] = await result;
  expect(code).toBe(1);
  expect(err).toContain("requested permission");
  expect(await snapshot()).toEqual({
    sessionId: id,
    available: true,
    turns: [],
    messages: [{ messageId, status: "discarded", turnNumber: null }],
  });
}, 12000);

test("a queued prompt that cannot be written to the adapter has no turn", async () => {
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
  expect(lines.at(-1)).toEqual({ type: "sending", messageId });
  expect(lines.at(-2)).toMatchObject({
    type: "end",
    number: 1,
    stopReason: "end_turn",
  });
  expect((await snapshot()).messages).toEqual([
    { messageId, status: "discarded", turnNumber: null },
  ]);
}, 12000);

test.each(["SIGTERM", "SIGKILL"] as const)(
  "%s preserves live partial text",
  async (signal) => {
    const result = dispatch("wait");
    const id = await waitForText('"ready"');
    child?.kill(signal);
    await result;
    const lines = entries(await journalText(id));
    expect(lines[1]).toEqual({ type: "text", number: 1, text: "ready" });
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
  12000,
);
