import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { SessionRecord, TurnsSnapshot } from "../../src/contract.ts";
import { callerMcp } from "../../src/dispatch/caller-mcp.ts";
import {
  codexCallerEvidence,
  qualifiedCallerTools,
} from "../../src/dispatch/caller-profile.ts";
import {
  currentInstalledRegistryIdentity,
  installedAdapter,
  installedTarget,
} from "../../src/installed-target.ts";
import { receiveDownload } from "../../src/remote/attachment-download.ts";
import {
  sendQuestionAnswer,
  sendSessionMessage,
} from "../../src/session-channel.ts";
import {
  readSubmission,
  removeSubmission,
  stageSubmission,
} from "../../src/sessions/answer-submission.ts";
import {
  decodeAttachments,
  encodeAttachments,
} from "../../src/sessions/attachment-frames.ts";
import {
  attachmentContent,
  readStoredAttachment,
  storeAttachment,
} from "../../src/sessions/attachments.ts";
import { correlatedReply } from "../../src/sessions/correlated-reply.ts";
import { readQuestion, validateAnswer } from "../../src/sessions/question.ts";
import { reserveQuestionSlot } from "../../src/sessions/question-pool.ts";
import { persistOrphan, startSession } from "../../src/sessions.ts";
import type { TestScenario } from "../../src/test-acp.ts";
import { readCallerEvents } from "../../src/turn-history.ts";
import { openTurnJournal } from "../../src/turn-journal.ts";
import { detectedCallerEnv } from "../fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../../src/cli.ts");
const adapter = resolve(import.meta.dir, "../../src/taube-test-acp.ts");
const question = {
  context: "Implementing storage",
  finding: "src/store.ts:10 accepts two formats",
  question: "Which format should I write?",
  kind: "single",
  options: [
    { id: "A", label: "JSON", consequence: "Human readable" },
    { id: "B", label: "Binary", consequence: "Compact" },
  ],
  allowOther: true,
  recommendation: { id: "A", why: "Readable diagnostics" },
  canContinue: true,
};
let root: string;
let cwd: string;
let home: string;
let children: ReturnType<typeof Bun.spawn>[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "taube-caller-tools-")));
  cwd = join(root, "work");
  home = join(root, "state");
  children = [];
  await mkdir(cwd);
});

afterEach(async () => {
  for (const child of children) if (child.exitCode === null) child.kill();
  await Promise.all(children.map((child) => child.exited));
  await rm(root, { force: true, recursive: true });
});

function start(
  args: string[],
  probe = true,
  callerSession = "fixture",
  blockingMs?: number,
) {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd,
    env: {
      ...process.env,
      ...detectedCallerEnv,
      GROK_SESSION_ID: callerSession,
      HOME: root,
      LOSOFT_TAUBE_HOME: home,
      TAUBE_DISPATCHER: "caller",
      TAUBE_TEST_CALLER_TOOLS: probe ? "1" : undefined,
      TAUBE_TEST_CALLER_BLOCKING_MS: blockingMs?.toString(),
      TAUBE_PROCESS_OWNER: undefined,
      FAKE_ROOT: root,
      PATH: `${root}:${process.env.PATH}`,
    },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  children.push(child);
  return Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
}

async function json<T>(args: string[], blockingMs?: number) {
  const [code, out, err] = await start(args, true, "fixture", blockingMs);
  expect(code, err).toBe(0);
  return JSON.parse(out) as T;
}

async function scenario(
  steps: TestScenario["steps"],
  sessionEntryPoint?: TestScenario["sessionEntryPoint"],
  rejectMcp?: boolean,
  modernDiscovery?: boolean,
) {
  const path = join(root, "scenario.json");
  await writeFile(
    path,
    JSON.stringify({ steps, sessionEntryPoint, rejectMcp, modernDiscovery }),
  );
  await writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        codex: { argv: [process.execPath, adapter, "--scenario", path] },
      },
    }),
  );
}

async function questions(id: string, host?: string) {
  const result = await json<
    Pick<import("../../src/sessions.ts").SessionWithQuestions, "questions">
  >(["sessions", "questions", id, ...(host ? ["--host", host] : [])]);
  return result.questions ?? [];
}

async function current(host?: string) {
  const result = await json<{ sessions: SessionRecord[] }>([
    "sessions",
    "list",
    "--all",
    ...(host ? ["--host", host] : []),
  ]);
  return result.sessions[0];
}

async function pending(host?: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const session = await current(host);
    if (session?.questionPending) return session;
    if (session?.status === "failed")
      throw new Error(session.error ?? "Dispatch failed.");
    await Bun.sleep(20);
  }
  throw new Error("No pending question.");
}

test("question and answer schemas enforce kind, required data and known IDs", () => {
  for (const key of [
    "context",
    "finding",
    "question",
    "recommendation",
  ] as const)
    expect(() => readQuestion({ ...question, [key]: undefined })).toThrow();
  const single = readQuestion(question).question;
  expect(validateAnswer(single, { choices: ["A"] }).choices).toEqual(["A"]);
  expect(validateAnswer(single, { other: "TOML" }).other).toBe("TOML");
  expect(() => validateAnswer(single, { choices: ["A", "B"] })).toThrow();
  expect(() => validateAnswer(single, { choices: ["X"] })).toThrow();
  expect(() =>
    validateAnswer({ ...single, allowOther: false }, { other: "TOML" }),
  ).toThrow();
  expect(
    validateAnswer({ ...single, kind: "multi" }, { choices: ["A", "B"] })
      .choices,
  ).toEqual(["A", "B"]);
  expect(() =>
    validateAnswer({ ...single, kind: "multi" }, { choices: ["B", "B"] }),
  ).toThrow();
  const text = readQuestion({
    ...question,
    kind: "text",
    options: [],
    recommendation: { text: "JSON", why: "Readable" },
  }).question;
  expect(validateAnswer(text, { text: "JSON" }).text).toBe("JSON");
  expect(() => validateAnswer(text, { choices: ["A"] })).toThrow();
});

test("attachments use the target content capabilities and verified fallback", async () => {
  const priorHome = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  const id = randomUUID();
  try {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const wav = Buffer.from("RIFF\0\0\0\0WAVE");
    const [image, audio, text] = await Promise.all([
      storeAttachment(id, "image.png", png),
      storeAttachment(id, "sound.wav", wav),
      storeAttachment(id, "report.txt", Buffer.from("report")),
    ]);
    expect(await attachmentContent(id, image, { image: true })).toMatchObject({
      type: "image",
      data: png.toString("base64"),
    });
    expect(await attachmentContent(id, audio, { audio: true })).toMatchObject({
      type: "audio",
      data: wav.toString("base64"),
    });
    expect(
      await attachmentContent(id, text, { embeddedContext: true }),
    ).toMatchObject({
      type: "resource",
      resource: { text: "report" },
    });
    expect(await attachmentContent(id, image)).toMatchObject({
      type: "resource_link",
      uri: expect.stringContaining(image.id),
    });
    expect(await readStoredAttachment(id, image.id)).toEqual(png);
  } finally {
    if (priorHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = priorHome;
  }
});

test(
  "MCP registration, late answer, attachment fetch and correlated turn",
  async () => {
    await writeFile(join(cwd, "report.txt"), "report from the agent");
    await scenario([
      {
        prompt: "original brief",
        text: "working",
        toolCalls: [
          { name: "ask_caller", arguments: {}, isError: true },
          {
            name: "progress",
            arguments: { phase: "validate", step: 1, total: 3 },
          },
          {
            name: "ask_caller",
            arguments: { ...question, attachments: ["report.txt"] },
            contains: "pending",
          },
        ],
      },
      {
        prompt: "/compact",
        text: "compacted",
        toolCalls: [{ name: "brief", contains: "Readable diagnostics" }],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "done",
        toolCalls: [
          { name: "brief", contains: "original brief" },
          { name: "brief", contains: "follow_up" },
        ],
      },
    ]);
    const dispatch = start([
      "dispatch",
      "codex",
      "--prompt",
      "original brief",
      "--output",
      "json",
      "--require-caller-tool",
      "ask_caller",
    ]);
    const session = await pending();
    const id = session.id;
    const watch = start(["sessions", "watch", "--id", id]);
    const turnWatch = start(["sessions", "turns", id, "--watch", "--deltas"]);
    const wait = await json<{ sessions: SessionRecord[] }>([
      "sessions",
      "wait",
      id,
      "--until-question",
    ]);
    const inline = await json<{
      sessions: { attachments: { dataBase64: string }[] }[];
    }>(["sessions", "wait", "--until-question", "--include-attachments", id]);
    expect(
      Buffer.from(
        inline.sessions[0].attachments[0].dataBase64,
        "base64",
      ).toString(),
    ).toBe("report from the agent");
    const [unscoped, unscopedOutput, scopeError] = await start(
      [
        "sessions",
        "wait",
        "--until-question",
        "--include-attachments",
        id,
        "--all",
      ],
      true,
      "other-conversation",
    );
    expect(unscoped).not.toBe(0);
    expect(unscopedOutput).toBe("");
    expect(scopeError).toContain("initiating caller and dispatcher");
    const [wrongMode] = await start([
      "sessions",
      "wait",
      "--include-attachments",
      id,
    ]);
    expect(wrongMode).not.toBe(0);
    expect(wait.sessions[0].questionPending).toBe(true);
    expect(session.callerTools).toEqual({
      ask_caller: { state: "available", reason: null },
      progress: { state: "available", reason: null },
      brief: { state: "available", reason: null },
    });
    expect(wait.sessions[0]).not.toHaveProperty("questions");
    const [unauthorized, leaked] = await start([
      "sessions",
      "questions",
      id,
      "--dispatcher",
      "other",
    ]);
    expect(unauthorized).not.toBe(0);
    expect(leaked).toBe("");
    expect(session).not.toHaveProperty("questions");
    const asked = (await questions(id))[0].question;
    expect(asked?.sessionContext.phase).toBe("validate");
    const file = asked?.attachments[0];
    expect(file?.mimeType).toBe("text/plain");
    const output = join(root, "retrieved");
    await json(["sessions", "attachment", id, file?.id ?? "", "-o", output]);
    expect(await readFile(join(output, "report.txt"), "utf8")).toBe(
      "report from the agent",
    );
    const [invalid] = await start([
      "sessions",
      "answer",
      id,
      "--question-id",
      asked.id,
      "--choose",
      "Z",
    ]);
    expect(invalid).not.toBe(0);
    await json(["sessions", "compact", id]);
    await Bun.sleep(550);
    const answerArgs = [
      "sessions",
      "answer",
      id,
      "--question-id",
      asked.id,
      "--choose",
      "B",
      "--attach",
      join(cwd, "report.txt"),
    ];
    const [receipt, duplicate] = await Promise.all([
      json<{ receiptId: string }>(answerArgs),
      json<{ receiptId: string }>(answerArgs),
    ]);
    expect(duplicate).toEqual(receipt);
    const [code, out, err] = await dispatch;
    expect(code, err).toBe(0);
    expect(JSON.parse(out).finalResponse).toBe("done");
    expect(await json<typeof receipt>(answerArgs)).toEqual(receipt);
    const [conflict] = await start([
      ...answerArgs,
      "--comment",
      "Changed answer",
    ]);
    expect(conflict).not.toBe(0);
    const [outsider] = await start([...answerArgs, "--dispatcher", "other"]);
    expect(outsider).not.toBe(0);
    const turns = await json<TurnsSnapshot>(["sessions", "turns", id]);
    expect(turns.turns[2].answersQuestionId).toBe(asked?.id);
    expect(turns.runEvents).toContainEqual(
      expect.objectContaining({
        type: "question_answered",
        questionId: asked.id,
        originatingTurn: 1,
      }),
    );
    expect(turns.turns[2].response).toBe("done");
    const archived = await current();
    expect(archived).toMatchObject({
      id,
      progress: { phase: "validate" },
    });
    expect(archived.questionPending).not.toBe(true);
    expect(archived).not.toHaveProperty("questions");
    expect((await questions(id))[0].answer).toMatchObject({
      choices: ["B"],
      delivery: "follow_up",
    });
    expect(await readdir(join(home, "submissions", id))).toEqual([]);
    const [watchCode, stream, watchErr] = await watch;
    expect(watchCode, watchErr).toBe(0);
    const events = stream
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const firstSnapshot = events.find((event) => event.type === "snapshot");
    const askedEvent = events.find((event) => event.type === "question_asked");
    expect(askedEvent.questionId).toBe(asked.id);
    expect(askedEvent.seq).toBeLessThanOrEqual(
      firstSnapshot.sessions[0].eventWatermark,
    );
    const lifecycleSeq = events
      .filter((event) => "seq" in event)
      .map((event) => event.seq);
    expect(lifecycleSeq).toEqual(
      [...new Set(lifecycleSeq)].sort((a, b) => a - b),
    );
    const answerIndex = events.findIndex(
      (event) => event.type === "question_answered",
    );
    expect(answerIndex).toBeGreaterThanOrEqual(0);
    const known = events
      .slice(answerIndex)
      .filter((event) => event.type === "status");
    expect(known.at(-1)?.session.status).toBe("completed");
    const [turnCode, turnStream, turnErr] = await turnWatch;
    expect(turnCode, turnErr).toBe(0);
    const deltas = turnStream
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const answerDelta = deltas.findIndex(
      (delta) => delta.event?.type === "question_answered",
    );
    expect(answerDelta).toBeGreaterThanOrEqual(0);
    expect(
      deltas.slice(answerDelta).find((delta) => delta.type === "turn")?.turn
        .answersQuestionId,
    ).toBe(asked?.id);
  },
  scaled(15_000),
);

test("deadline applies recommendation through the blocking tool result", async () => {
  await scenario([
    {
      prompt: "brief",
      text: "done",
      toolCalls: [
        { name: "ask_caller", arguments: question, contains: "autoApplied" },
      ],
    },
  ]);
  const result = await json<{ sessionId: string; finalResponse: string }>(
    [
      "dispatch",
      "codex",
      "--prompt",
      "brief",
      "--output",
      "json",
      "--question-deadline",
      "1000ms",
    ],
    1500,
  );
  expect(result.finalResponse).toBe("done");
  const session = await current();
  expect((await questions(session.id))[0]?.answer).toMatchObject({
    autoApplied: true,
    delivery: "tool_result",
    choices: ["A"],
  });
});

test(
  "a recommendation applied after the tool deadline queues a correlated answer",
  async () => {
    await scenario([
      {
        prompt: "brief",
        text: "waiting",
        toolCalls: [
          {
            name: "ask_caller",
            arguments: {
              ...question,
              kind: "text",
              options: [],
              canContinue: false,
              recommendation: { text: "JSON", why: "Readable" },
            },
            contains: "pending",
          },
        ],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "done",
      },
    ]);
    const result = await json<{ sessionId: string; finalResponse: string }>([
      "dispatch",
      "codex",
      "--prompt",
      "brief",
      "--output",
      "json",
      "--question-deadline",
      "1000ms",
    ]);
    expect(result.finalResponse).toBe("done");
    const session = await current();
    const entry = (await questions(session.id))[0];
    expect(entry?.answer).toMatchObject({
      autoApplied: true,
      delivery: "follow_up",
      text: "JSON",
    });
    const turns = await json<TurnsSnapshot>([
      "sessions",
      "turns",
      result.sessionId,
    ]);
    expect(turns.turns[1].answersQuestionId).toBe(entry?.question.id);
  },
  scaled(10_000),
);

test("ACP capability without qualification preserves ordinary dispatch", async () => {
  await scenario([
    { prompt: "brief", text: "done" },
    {
      prompt: "unused",
      text: "unused",
      toolCalls: [
        {
          name: "progress",
          arguments: { phase: "validate", step: 1, total: 1 },
        },
      ],
    },
  ]);
  const args = ["dispatch", "codex", "--prompt", "brief", "--output", "json"];
  const [code, out, err] = await start(args, false);
  expect(code, err).toBe(0);
  expect(JSON.parse(out).callerTools.progress).toEqual({
    state: "unavailable",
    reason: "unverified_profile",
  });
  const [required, failed] = await start(
    [...args, "--require-tool", "progress"],
    false,
  );
  expect(required).not.toBe(0);
  expect(JSON.parse(failed)).toMatchObject({
    promptDelivered: false,
    failure: {
      code: "required_tool_unavailable",
      tools: { progress: "unverified_profile" },
    },
  });
});

test.each(["load", "resume"] as const)(
  "isolated session/%s opens a fresh caller MCP binding",
  async (entryPoint) => {
    await scenario([{ prompt: "first", text: "first" }]);
    const first = await json<{ sessionId: string }>([
      "dispatch",
      "codex",
      "--prompt",
      "first",
      "--output",
      "json",
    ]);
    await scenario(
      [
        {
          prompt: "second",
          text: "second",
          toolCalls: [
            {
              name: "progress",
              arguments: { phase: "resumed", step: 1, total: 1 },
            },
          ],
        },
      ],
      entryPoint,
    );
    const second = await json<{
      finalResponse: string;
      progress: { phase: string };
    }>([
      "sessions",
      "resume",
      first.sessionId,
      "--prompt",
      "second",
      "--output",
      "json",
    ]);
    expect(second).toMatchObject({
      finalResponse: "second",
      progress: { phase: "resumed" },
    });
  },
);

test("ACP connections reject unregistered, foreign and stale caller MCP server IDs", async () => {
  const config = { ask: true, onRegistered: async () => {}, call: () => ({}) };
  const first = callerMcp(config);
  const second = callerMcp(config);
  const [{ serverId }] = first.advertise();
  second.advertise();
  const request = { serverId, requestId: "probe", method: "tools/list" };
  expect(await second.handle(request)).toHaveProperty("error.code", -32602);
  expect(
    await first.handle({
      ...request,
      method: "tools/call",
      params: { name: "progress" },
    }),
  ).toHaveProperty("error.code", -32602);
  expect(await first.handle(request)).toHaveProperty("result.tools");
  first.unsupported("registration_failed");
  expect(await first.handle(request)).toHaveProperty("error.code", -32602);
});

test("Codex-style discovery and listing lead to an attributed stateless invocation", async () => {
  await scenario(
    [
      {
        prompt: "brief",
        text: "done",
        toolCalls: [
          {
            name: "progress",
            arguments: { phase: "modern", step: 1, total: 1 },
            contains: "complete",
          },
        ],
      },
    ],
    undefined,
    false,
    true,
  );
  const [code, out, err] = await start([
    "dispatch",
    "codex",
    "--prompt",
    "brief",
    "--output",
    "json",
    "--require-tool",
    "progress",
  ]);
  expect(code, err).toBe(0);
  expect(err).toContain('"method":"server/discover"');
  expect(err).toContain('"method":"tools/call"');
  expect(JSON.parse(out)).toMatchObject({
    finalResponse: "done",
    progress: { phase: "modern" },
    callerTools: { progress: { state: "available", reason: null } },
  });
});

test("orphan closure keeps its decision time and sequence after projection is lost", async () => {
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const record = await startSession("codex", cwd, null);
    const journal = await openTurnJournal(record.id);
    await journal.start("brief");
    const id = randomUUID();
    const at = new Date(Date.now() - 1000).toISOString();
    const parsed = readQuestion(question).question;
    const seq = await journal.callerEvent({
      type: "question_asked",
      questionId: id,
      at,
      originatingTurn: 1,
    });
    await record.setQuestions(
      [
        {
          question: {
            ...parsed,
            id,
            at,
            deadline: at,
            attachments: [],
            sessionContext: { brief: "brief" },
          },
        },
      ],
      true,
      seq,
    );
    await journal.close("interrupted");
    await record.finish("interrupted", 1);
    const path = join(home, "sessions", `${record.id}.json`);
    const original = await readFile(path, "utf8");
    const [closed, replay] = await Promise.all([
      persistOrphan(path, record.id),
      persistOrphan(path, record.id),
    ]);
    expect(closed).toMatchObject({ eventWatermark: 2 });
    expect(replay?.eventWatermark).toBe(2);
    expect(closed?.questionPending).toBeUndefined();
    await writeFile(path, original);
    expect((await persistOrphan(path, record.id))?.eventWatermark).toBe(2);
    const events = await readCallerEvents(record.id, 2);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      type: "question_closed",
      reason: "expired",
      at: closed?.finishedAt,
      seq: 2,
      originatingTurn: 1,
    });
    await writeFile(path, original);
    await appendFile(
      join(home, "turns", `${record.id}.ndjson`),
      '{"type":"question_answered"',
    );
    const unresolved = await persistOrphan(path, record.id);
    expect(unresolved).toMatchObject({
      questionPending: true,
      eventWatermark: 1,
    });
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
  }
});

test.each(["follow_up", "tool_result"] as const)(
  "a committed %s answer recovers its receipt without redelivery",
  async (delivery) => {
    const previous = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    try {
      const record = await startSession("codex", cwd, null);
      const journal = await openTurnJournal(record.id);
      await journal.start("brief");
      const id = randomUUID();
      const at = new Date().toISOString();
      const entry = {
        ...readQuestion(question).question,
        id,
        at,
        attachments: [],
        sessionContext: { brief: "brief" },
      };
      const seq = await journal.callerEvent({
        type: "question_asked",
        questionId: id,
        at,
        originatingTurn: 1,
      });
      await record.setQuestions([{ question: entry }], true, seq);
      const answer = {
        questionId: id,
        at,
        ...(delivery === "follow_up"
          ? { messageId: randomUUID() }
          : { receiptId: randomUUID() }),
        delivery,
        answerer: "caller",
        choices: ["A"],
        attachments: [],
        autoApplied: false,
      };
      if (delivery === "follow_up") await journal.queueAnswer(answer, 1, at);
      else await journal.answerToolResult(answer, 1);
      await journal.close("interrupted");
      await record.finish("interrupted", 1);
      const path = join(home, "sessions", `${record.id}.json`);
      const original = await readFile(path, "utf8");
      const recovered = await persistOrphan(path, record.id);
      expect(recovered).toMatchObject({
        eventWatermark: 2,
        questions: [{ answer }],
      });
      expect(recovered?.questionPending).toBeUndefined();
      await writeFile(path, original);
      expect(await persistOrphan(path, record.id)).toMatchObject({
        eventWatermark: 2,
        questions: [{ answer }],
      });
      expect(await readCallerEvents(record.id, 2)).toHaveLength(2);
    } finally {
      if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = previous;
    }
  },
);

test("correlated workflow replies select the final linked turn and reject discarded delivery", () => {
  const at = new Date().toISOString();
  const events = [1, 2, 9].flatMap((originatingTurn) => [
    {
      type: "question_asked" as const,
      questionId: String(originatingTurn),
      at,
      originatingTurn,
    },
    {
      type: "question_answered" as const,
      questionId: String(originatingTurn),
      at,
      delivery: "follow_up" as const,
      autoApplied: false,
    },
  ]);
  const messages = [1, 2, 9].map((n) => ({
    messageId: String(n),
    status: "delivered" as const,
    promptDelivered: true,
    turnNumber: n + 1,
    answersQuestionId: String(n),
  }));
  expect(correlatedReply(1, events, messages)).toEqual({
    kind: "answer",
    turn: 3,
  });
  expect(
    correlatedReply(1, events, [
      { ...messages[0], status: "discarded" },
      ...messages.slice(1),
    ]),
  ).toEqual({
    kind: "failed",
    code: "correlated_delivery_unresolved",
  });
});

test("binary upload framing rejects truncated and altered payloads", () => {
  const data = Buffer.alloc(96 * 1024, 97).toString("base64");
  const frame = encodeAttachments([{ name: "source.txt", data }]);
  expect(decodeAttachments(frame)).toEqual([{ name: "source.txt", data }]);
  expect(() => decodeAttachments(frame.subarray(0, -1))).toThrow();
  frame[frame.length - 1] = 98;
  expect(() => decodeAttachments(frame)).toThrow("digest");
});

test("attachment frames accept the exact aggregate limit and reject excess payloads", () => {
  const size = 10 * 1024 * 1024;
  const data = Buffer.alloc(size, 97).toString("base64");
  const file = { name: "maximum.txt", data };
  const framed = encodeAttachments([file, file]);
  expect(
    decodeAttachments(framed).map((part) =>
      Buffer.byteLength(part.data, "base64"),
    ),
  ).toEqual([size, size]);
  expect(() =>
    encodeAttachments([file, file, { name: "one.txt", data: "YQ==" }]),
  ).toThrow("20 MiB");
  expect(() =>
    encodeAttachments([
      {
        name: "too-big.txt",
        data: Buffer.alloc(size + 1, 97).toString("base64"),
      },
    ]),
  ).toThrow("limit");
});

test("registration parameter rejection retries opening without delivering a duplicate prompt", async () => {
  await scenario(
    [
      { prompt: "brief", text: "done" },
      { prompt: "unused", text: "unused", toolCalls: [{ name: "brief" }] },
    ],
    undefined,
    true,
  );
  const args = ["dispatch", "codex", "--prompt", "brief", "--output", "json"];
  const [code, out, err] = await start(args);
  expect(code, err).toBe(0);
  expect(JSON.parse(out)).toMatchObject({
    finalResponse: "done",
    callerTools: {
      brief: { state: "unavailable", reason: "registration_failed" },
    },
  });
  const [required, failed] = await start([...args, "--require-tool", "brief"]);
  expect(required).not.toBe(0);
  expect(JSON.parse(failed)).toMatchObject({
    promptDelivered: false,
    failure: { tools: { brief: "registration_failed" } },
  });
});

test("unregistered required tool fails before the adapter receives a prompt", async () => {
  await scenario([{ prompt: "brief", text: "done" }]);
  const [code, out, err] = await start([
    "dispatch",
    "codex",
    "--prompt",
    "brief",
    "--output",
    "json",
    "--require-caller-tool",
    "brief",
  ]);
  expect(code).not.toBe(0);
  expect(err).toContain("brief (unsupported_transport)");
  expect(JSON.parse(out).promptDelivered).toBe(false);
});

test("callee cannot attach a symlink outside the worktree", async () => {
  const outside = join(root, "private.txt");
  await writeFile(outside, "outside");
  await symlink(outside, join(cwd, "link"));
  await scenario([
    {
      prompt: "brief",
      text: "done",
      toolCalls: [
        {
          name: "ask_caller",
          arguments: { ...question, attachments: ["link"] },
          isError: true,
          contains: "inside the worktree",
        },
      ],
    },
  ]);
  const result = await json<{ finalResponse: string }>([
    "dispatch",
    "codex",
    "--output",
    "json",
    "--prompt",
    "brief",
  ]);
  expect(result.finalResponse).toBe("done");
  expect(await questions((await current()).id)).toEqual([]);
});

const sshLab = process.env.TAUBE_TEST_ATTACHMENT_SSH_HOST;
test(
  "forwarded SSH commands carry an answer attachment and fetch agent files",
  async () => {
    const hostDir = join(root, "fixture-host");
    await mkdir(hostDir);
    await mkdir(home);
    let command = [process.execPath, cli];
    if (sshLab) {
      // The local SSH alias reaches a disposable host sharing this workspace path.
      command = [
        "sh",
        "-c",
        `
      export HOME="$1" LOSOFT_TAUBE_HOME="$1" TAUBE_TEST_CALLER_TOOLS=1
      export TAUBE_REGISTRY_FILE="$2" TAUBE_OFFLINE=1
      cd "$1" || exit 1
      shift 2
      if test -f interrupt-download; then
        for arg in "$@"; do
          if test "$arg" = --relay-attachment-bytes; then
            "$@" | head -c 1024
            exit 75
          fi
        done
      fi
      exec "$@"
    `,
        "taube-lab",
        hostDir,
        resolve(import.meta.dir, "../fixtures/offline-registry.json"),
        ...command,
      ];
    } else {
      await symlink(
        resolve(import.meta.dir, "../fixtures/fake-ssh.cjs"),
        join(root, "ssh"),
      );
    }
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        hosts: { fixture: { ssh: sshLab ?? "fixture-host", command } },
      }),
    );
    const path = join(cwd, "agent.txt");
    const agentBytes = "a".repeat(96 * 1024);
    await writeFile(path, agentBytes);
    await writeFile(join(cwd, "extra-b.txt"), "b".repeat(96 * 1024));
    await writeFile(join(cwd, "extra-c.txt"), "c".repeat(96 * 1024));
    const callerFile = join(root, "caller.txt");
    const callerBytes = "b".repeat(1024 * 1024 + 17);
    await writeFile(callerFile, callerBytes);
    await scenario([
      {
        prompt: "remote brief",
        text: "waiting",
        toolCalls: [
          ...(!sshLab
            ? [
                {
                  name: "progress" as const,
                  arguments: { phase: "remote-validate" },
                },
              ]
            : []),
          {
            name: "ask_caller" as const,
            arguments: {
              ...question,
              attachments: ["agent.txt", "extra-b.txt", "extra-c.txt"],
            },
            contains: "pending",
          },
        ],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "remote done",
      },
    ]);
    const host = ["--host", "fixture"];
    const dispatch = start([
      "dispatch",
      "codex",
      "--cwd",
      cwd,
      "--prompt",
      "remote brief",
      "--output",
      "json",
      "--require-caller-tool",
      "ask_caller",
      "--question-deadline",
      "15s",
      ...host,
    ]);
    const session = await pending("fixture");
    const id = session.id;
    const wait = await json<{ sessions: SessionRecord[] }>([
      "sessions",
      "wait",
      "--until-question",
      id,
      ...host,
    ]);
    expect(wait.sessions[0].questionId).toBe(session.questionId);
    expect(wait.sessions[0]).not.toHaveProperty("questions");
    const overflow = await json<{
      attachmentsOmitted?: string;
      sessions: { attachments: object[] }[];
    }>([
      "sessions",
      "wait",
      "--include-attachments",
      "--until-question",
      id,
      ...host,
    ]);
    expect(overflow.attachmentsOmitted).toBe("too_large");
    expect(overflow.sessions[0].attachments).toHaveLength(3);
    for (const file of overflow.sessions[0].attachments)
      expect(file).not.toHaveProperty("dataBase64");
    const asked = (await questions(id, "fixture"))[0].question;
    const dir = join(root, "fetched");
    await json([
      "sessions",
      "attachment",
      id,
      asked.attachments[0].id,
      "-o",
      dir,
      ...host,
    ]);
    expect(await readFile(join(dir, "agent.txt"), "utf8")).toBe(agentBytes);
    const [outside, leaked] = await start(
      [
        "sessions",
        "attachment",
        id,
        asked.attachments[0].id,
        "-o",
        join(root, "denied"),
        ...host,
      ],
      true,
      "outsider",
    );
    expect(outside).not.toBe(0);
    expect(leaked).toBe("");
    if (sshLab) {
      await writeFile(join(hostDir, "interrupt-download"), "");
      const interrupted = join(root, "interrupted");
      const [status] = await start([
        "sessions",
        "attachment",
        id,
        asked.attachments[0].id,
        "-o",
        interrupted,
        ...host,
      ]);
      expect(status).toBe(75);
      expect(await readdir(interrupted)).toEqual([]);
    }
    if (!sshLab) {
      const [conflict, , diagnostic] = await start([
        "sessions",
        "answer",
        id,
        "--question-id",
        asked.id,
        "--other",
        "custom",
        "--attach",
        callerFile,
        "--relay-attachments",
        ...host,
      ]);
      expect(conflict).not.toBe(0);
      expect(diagnostic).toContain("one attachment source");
      expect((await questions(id, "fixture"))[0].answer).toBeUndefined();
    }
    await json([
      "sessions",
      "answer",
      id,
      "--question-id",
      asked.id,
      "--other",
      "custom",
      "--attach",
      callerFile,
      ...host,
    ]);
    const [code, out, err] = await dispatch;
    expect(code, err).toBe(0);
    expect(JSON.parse(out).finalResponse).toBe("remote done");
    if (!sshLab) {
      const [watchCode, output, watchError] = await start([
        "sessions",
        "watch",
        "--id",
        id,
        ...host,
      ]);
      expect(watchCode, watchError).toBe(0);
      const events = output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const replay = events.filter((event) => Number.isSafeInteger(event.seq));
      expect(replay.map((event) => event.seq)).toEqual([1, 2, 3]);
      expect(replay.map((event) => event.type).sort()).toEqual([
        "progress",
        "question_answered",
        "question_asked",
      ]);
      expect(
        replay.every(
          (event) => event.host === "fixture" && event.sessionId === id,
        ),
      ).toBe(true);
      expect(JSON.stringify(replay)).not.toContain("Readable diagnostics");
    }

    const answer = (await questions(id, "fixture"))[0]?.answer;
    expect(answer).toMatchObject({
      other: "custom",
      delivery: "follow_up",
      attachments: [{ name: "caller.txt" }],
    });
    expect(
      await readFile(
        join(hostDir, "attachments", id, answer?.attachments[0].id ?? ""),
        "utf8",
      ),
    ).toBe(callerBytes);
  },
  scaled(45_000),
);

test("a failed or corrupted download leaves no published attachment", async () => {
  const directory = join(root, "download");
  const bytes = Buffer.from("abc");
  const id = createHash("sha256").update(bytes).digest("hex");
  const options = {
    directory,
    id,
    metadata: { id, size: 3, name: "file.txt" },
  };
  expect(
    await receiveDownload({
      ...options,
      transfer: async (sink) => {
        await sink(Readable.from([bytes]));
        return 7;
      },
    }),
  ).toEqual({ code: 7 });
  await expect(
    receiveDownload({
      ...options,
      transfer: async (sink) => {
        await sink(Readable.from([Buffer.from("bad")]));
        return 0;
      },
    }),
  ).rejects.toThrow("digest");
  await expect(
    receiveDownload({
      ...options,
      transfer: async (sink) => {
        await sink(
          Readable.from(
            (async function* () {
              yield bytes.subarray(0, 1);
              throw new Error("transport interrupted");
            })(),
          ),
        );
        return 0;
      },
    }),
  ).rejects.toThrow("transport interrupted");
  expect(await readdir(directory)).toEqual([]);
});

test("only the independently eligible native tool is registered for the exact local profile", async () => {
  const profile = {
    installedRegistryId: "codex-acp",
    name: "@agentclientprotocol/codex-acp",
    version: "2.15.0",
    entryPoint: "session/new",
    protocolVersion: 1,
    sdkVersion: "1.9.0",
    permissionMode: "caller",
    installedOnly: true,
    launcher: {
      source: "registry-install",
      registryId: "codex-acp",
      version: "2.15.0",
      command: "codex-acp",
      args: [],
    },
  } as const;
  const local = { ...profile, launcher: { ...profile.launcher, args: [] } };
  expect(codexCallerEvidence["session/new"]).toEqual([
    "progress",
    "brief",
    "ask_caller",
  ]);
  expect(qualifiedCallerTools(local)).toEqual(["progress"]);
  const native = {
    ...local,
    launcher: { ...local.launcher, source: "registry-install" as const },
    mcpCapabilities: { acp: true, http: true, sse: false },
  };
  expect(qualifiedCallerTools(native)).toEqual(["progress", "ask_caller"]);
  for (const change of [
    { entryPoint: "session/load" },
    { mcpCapabilities: { acp: true, http: true } },
    { mode: "custom" },
    { acceptEdits: true },
    { acceptEdits: false },
    { launcher: { ...native.launcher, args: ["--config", "changed"] } },
    {
      launcher: { ...native.launcher, defaults: { CODEX_HOME: "/different" } },
    },
  ]) {
    expect(qualifiedCallerTools({ ...native, ...change })).toEqual([
      "progress",
    ]);
  }
  expect(
    qualifiedCallerTools({ ...local, entryPoint: "session/load" }),
  ).toEqual(["progress"]);
  for (const change of [
    { entryPoint: "session/resume" },
    { version: "2.15.1" },
    { protocolVersion: 2 },
    { sdkVersion: "1.9.1" },
    { name: "test-codex" },
    { remote: true },
    { workflow: true },
    { allowances: ["once"] },
    { installedOnly: false },
    { permissionMode: "deny" as const },
    { launcher: { ...local.launcher, source: "managed" as const } },
    { launcher: { ...local.launcher, source: "user-config" as const } },
  ]) {
    expect(qualifiedCallerTools({ ...local, ...change })).toEqual([]);
  }

  const calls: string[] = [];
  const mcp = callerMcp({
    ask: true,
    onRegistered: async () => {},
    sessionId: () => "active",
    call: (name) => {
      calls.push(name);
      return { content: [] };
    },
  });
  const [{ serverId }] = mcp.advertise(qualifiedCallerTools(local), true);
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const request = {
    serverId,
    requestId: "registered",
    method: "tools/list",
    params: { _meta: meta },
  };
  expect(await mcp.handle(request)).toHaveProperty("error.code", -32602);
  expect(
    await mcp.handle({ ...request, method: "server/discover" }),
  ).toHaveProperty("result.resultType", "complete");
  expect(await mcp.handle(request)).toMatchObject({
    result: { tools: [expect.objectContaining({ name: "progress" })] },
  });
  expect(() => mcp.require(["brief"])).toThrow();
  for (const [sessionId, name] of [
    ["active", "ask_caller"],
    ["foreign", "progress"],
    [undefined, "progress"],
  ]) {
    expect(
      await mcp.handle({
        ...request,
        sessionId,
        method: "tools/call",
        params: { ...request.params, name },
      }),
    ).toHaveProperty("error.code", -32602);
  }
  expect(
    await mcp.handle({
      ...request,
      sessionId: "active",
      method: "tools/call",
      params: { ...request.params, name: "progress" },
    }),
  ).toHaveProperty("result.resultType", "complete");
  expect(calls).toEqual(["progress"]);
});

test("staged attachments are bound to the caller, dispatcher, question and session", async () => {
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const binding = {
      sessionId: randomUUID(),
      questionId: randomUUID(),
      actor: {
        host: "codex",
        conversationId: "caller",
        dispatcher: "original",
      },
    };
    const file = {
      name: "report.txt",
      data: Buffer.alloc(96 * 1024, 97).toString("base64"),
    };
    const id = (await stageSubmission(binding, [file])) as string;
    expect(await readSubmission(binding, id)).toEqual([
      expect.objectContaining(file),
    ]);
    for (const scope of [
      { questionId: randomUUID() },
      { actor: { ...binding.actor, host: "claude" } },
      { actor: { ...binding.actor, dispatcher: "other" } },
    ]) {
      await expect(
        readSubmission({ ...binding, ...scope }, id),
      ).rejects.toThrow("scope");
    }
    await expect(
      readSubmission({ ...binding, sessionId: randomUUID() }, id),
    ).rejects.toThrow();
    const folder = join(home, "submissions", binding.sessionId, id);
    const path = join(folder, "manifest.json");
    const original = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
      join(folder, original.files[0].sha256),
      Buffer.alloc(96 * 1024, 98),
    );
    await expect(readSubmission(binding, id)).rejects.toThrow("verification");
    await removeSubmission(binding.sessionId, id);
    expect(await readdir(join(folder, ".."))).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
  }
});

test("a conflicting concurrent answer never gets a receipt or a turn", async () => {
  await scenario([
    {
      prompt: "brief",
      text: "waiting",
      toolCalls: [
        { name: "ask_caller", arguments: question, contains: "pending" },
      ],
    },
    { prompt: "Caller answer for question ", promptPrefix: true, text: "done" },
  ]);
  const run = start([
    "dispatch",
    "codex",
    "--prompt",
    "brief",
    "--output",
    "json",
  ]);
  const session = await pending();
  await Bun.sleep(550);
  const responses = await Promise.all(
    ["A", "B"].map((choice) =>
      start([
        "sessions",
        "answer",
        session.id,
        "--question-id",
        session.questionId ?? "",
        "--choose",
        choice,
      ]),
    ),
  );
  expect(responses.map(([code]) => code).sort()).toEqual([0, 1]);
  const [status, , stderr] = await run;
  expect(status, stderr).toBe(0);
  const turns = await json<TurnsSnapshot>(["sessions", "turns", session.id]);
  expect(
    turns.turns.filter((turn) => turn.answersQuestionId === session.questionId),
  ).toHaveLength(1);
});

test("question capacity is atomic and reusable after settlement", async () => {
  const prior = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  const signal = new AbortController().signal;
  try {
    expect(await reserveQuestionSlot(0, signal)).toBeUndefined();
    const leases = await Promise.all([
      reserveQuestionSlot(1, signal),
      reserveQuestionSlot(1, signal),
    ]);
    try {
      expect(leases.filter(Boolean)).toHaveLength(1);
    } finally {
      await Promise.all(leases.map((release) => release?.()));
    }
    const next = await reserveQuestionSlot(1, signal);
    expect(next).toBeDefined();
    await next?.();
  } finally {
    if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = prior;
  }
});

test("identical manual answers receive the same receipt during a blocking call", async () => {
  await scenario([
    {
      prompt: "brief",
      text: "done",
      toolCalls: [
        { name: "ask_caller", arguments: question, contains: "answered" },
      ],
    },
  ]);
  const run = start(
    ["dispatch", "codex", "--prompt", "brief", "--output", "json"],
    true,
    "fixture",
    4000,
  );
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const session = await pending();
    const request = {
      type: "answer" as const,
      actor: { host: "grok", conversationId: "fixture", dispatcher: "caller" },
      questionId: session.questionId ?? "",
      answerer: "grok:fixture",
      input: { choices: ["A"] },
    };
    await expect(
      sendQuestionAnswer(session.id, {
        ...request,
        actor: { ...request.actor, dispatcher: "other" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      sendQuestionAnswer(session.id, {
        ...request,
        input: { choices: ["unknown"] },
      }),
    ).rejects.toMatchObject({ code: "invalid_answer" });
    await expect(
      sendQuestionAnswer(session.id, {
        ...request,
        input: { text: "é".repeat(35_000) },
      }),
    ).rejects.toMatchObject({ code: "too_large" });
    const [first, retry] = await Promise.all([
      sendQuestionAnswer(session.id, request),
      sendQuestionAnswer(session.id, request),
    ]);
    expect(first).toBeString();
    expect(retry).toBe(first);
    const [code, , error] = await run;
    expect(code, error).toBe(0);
    expect((await questions(session.id))[0].answer).toMatchObject({
      receiptId: first,
      delivery: "tool_result",
    });
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
  }
});

test(
  "a full per-home pool refuses another question and admits one after settlement",
  async () => {
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ maxPendingQuestions: 1 }),
    );
    await scenario([
      {
        prompt: "first",
        text: "waiting",
        toolCalls: [{ name: "ask_caller", arguments: question }],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "done",
      },
    ]);
    const first = start([
      "dispatch",
      "codex",
      "--prompt",
      "first",
      "--output",
      "json",
    ]);
    const open = await pending();
    await scenario([
      {
        prompt: "second",
        text: "busy",
        toolCalls: [
          {
            name: "ask_caller",
            arguments: question,
            contains: "retryable",
            isError: true,
          },
        ],
      },
    ]);
    const second = await json<{ finalResponse: string; sessionId: string }>([
      "dispatch",
      "codex",
      "--prompt",
      "second",
      "--output",
      "json",
    ]);
    expect(second.finalResponse).toBe("busy");
    expect(await questions(second.sessionId)).toEqual([]);
    expect(
      (await json<TurnsSnapshot>(["sessions", "turns", second.sessionId]))
        .eventWatermark,
    ).toBe(0);
    await json([
      "sessions",
      "answer",
      open.id,
      "--question-id",
      open.questionId ?? "",
      "--choose",
      "A",
    ]);
    expect((await first)[0]).toBe(0);
    await scenario([
      {
        prompt: "third",
        text: "done",
        toolCalls: [
          { name: "ask_caller", arguments: question, contains: "autoApplied" },
        ],
      },
    ]);
    expect(
      (
        await start(
          [
            "dispatch",
            "codex",
            "--prompt",
            "third",
            "--output",
            "json",
            "--question-deadline",
            "1000ms",
          ],
          true,
          "fixture",
          4000,
        )
      )[0],
    ).toBe(0);
  },
  scaled(15_000),
);

test.each(["stop", "owner loss"] as const)(
  "a pending question closes once after %s",
  async (cause) => {
    await scenario([
      {
        prompt: "brief",
        text: "waiting",
        toolCalls: [
          { name: "ask_caller", arguments: question, contains: "pending" },
        ],
      },
    ]);
    const run = start([
      "dispatch",
      "codex",
      "--prompt",
      "brief",
      "--output",
      "json",
    ]);
    const runner = children.at(-1);
    const open = await pending();
    if (cause === "stop") await json(["sessions", "stop", open.id]);
    else runner?.kill("SIGKILL");
    await run;
    const replay = await json<TurnsSnapshot>(["sessions", "turns", open.id]);
    expect(replay.runEvents).toContainEqual(
      expect.objectContaining({
        type: "question_closed",
        reason: "cancelled",
        questionId: open.questionId,
        seq: 2,
      }),
    );
    const [first, second] = await Promise.all([
      questions(open.id),
      questions(open.id),
    ]);
    expect(
      await Bun.file(join(home, "questions", `${open.id}.json`)).exists(),
    ).toBe(false);
    expect(first).toEqual(second);
    expect(first[0].answer).toBeUndefined();
    expect(
      Date.parse(first[0].question.deadline ?? "") -
        Date.parse(first[0].question.at),
    ).toBe(300_000);

    const turns = await json<TurnsSnapshot>(["sessions", "turns", open.id]);
    expect(turns.runEvents).toContainEqual(
      expect.objectContaining({
        type: "question_closed",
        questionId: open.questionId,
        reason: "cancelled",
      }),
    );
    expect(
      turns.runEvents?.filter((event) => event.type === "question_closed"),
    ).toHaveLength(1);
    expect((await current()).questionPending).toBeUndefined();
  },
);

test("an unanswered question holds its global and target execution slots", async () => {
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      maxSessions: 1,
      maxSessionsPerTarget: { codex: 1 },
    }),
  );
  await scenario([
    {
      prompt: "first",
      text: "waiting",
      toolCalls: [{ name: "ask_caller", arguments: question }],
    },
    { prompt: "Caller answer for question ", promptPrefix: true, text: "done" },
  ]);
  const run = start([
    "dispatch",
    "codex",
    "--prompt",
    "first",
    "--output",
    "json",
  ]);
  const open = await pending();
  type Slot = { limit: number; used: number; free: number };
  const hostStatus = await json<{
    status: {
      slots: Slot;
      targetSlots: Record<string, Slot>;
      targetPools: Record<string, string>;
    };
  }>(["host-info", "--json"]);
  expect(hostStatus.status.slots).toEqual({ limit: 1, used: 1, free: 0 });
  expect(
    hostStatus.status.targetSlots[hostStatus.status.targetPools.codex],
  ).toEqual({ limit: 1, used: 1, free: 0 });
  const [code, output] = await start([
    "dispatch",
    "codex",
    "--prompt",
    "second",
    "--queue-timeout-ms",
    "100",
    "--output",
    "json",
  ]);
  expect(code).not.toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    failure: { code: "queue_timeout" },
    promptDelivered: false,
  });
  await json([
    "sessions",
    "answer",
    open.id,
    "--question-id",
    open.questionId ?? "",
    "--choose",
    "A",
  ]);
  expect((await run)[0]).toBe(0);
});

async function installProductionFixture(
  steps: TestScenario["steps"],
  sessionEntryPoint: TestScenario["sessionEntryPoint"] = "load",
) {
  const script = join(root, "fixture-acp");
  const scenarioPath = join(root, "production-scenario.json");
  await writeFile(
    scenarioPath,
    JSON.stringify({
      modernDiscovery: true,
      sessionEntryPoint,
      steps,
    }),
  );
  const sdk = import.meta.resolve("@agentclientprotocol/sdk");
  const testAgent = resolve(import.meta.dir, "../../src/test-acp.ts");
  // Only the test peer imitates the native initialization fingerprint.
  await writeFile(
    script,
    `#!${process.execPath}
import { ndJsonStream } from ${JSON.stringify(sdk)};
import { Writable } from "node:stream";
import { createTestAgent } from ${JSON.stringify(testAgent)};
const scenario = await Bun.file(${JSON.stringify(scenarioPath)}).json();
const output = new TransformStream({
  transform(chunk, controller) {
    const message = JSON.parse(new TextDecoder().decode(chunk));
    if (message.result?.agentInfo) {
      message.result.agentInfo = { name: "@agentclientprotocol/codex-acp", version: "2.15.0" };
      message.result.agentCapabilities.mcpCapabilities = { acp:true, http:true, sse:false };
    }
    controller.enqueue(new TextEncoder().encode(JSON.stringify(message) + "\\n"));
  },
});
const flushed = output.readable.pipeTo(Writable.toWeb(process.stdout));
await createTestAgent(scenario).connect(ndJsonStream(output.writable, Bun.stdin.stream())).closed;
await flushed;
`,
  );
  await chmod(script, 0o700);
  const directory = join(home, "adapters", "codex-acp");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "active.json"),
    JSON.stringify({
      command: script,
      args: [],
      env: {},
      version: "2.15.0",
    }),
  );
}

test.each([false, true])(
  "receipt-backed production session/new accepts authorized answers (late %s)",
  async (late) => {
    await installProductionFixture([
      {
        prompt: "brief",
        text: "initial reply",
        toolCalls: [
          {
            name: "ask_caller",
            arguments: question,
            contains: late ? "pending" : "answered",
          },
        ],
      },
      ...(late
        ? [
            {
              prompt: "Caller answer for question ",
              promptPrefix: true,
              text: "correlated reply",
            },
          ]
        : []),
    ]);
    const run = start(
      [
        "dispatch",
        "codex",
        "--installed-only",
        "--permission-mode",
        "caller",
        "--require-tool",
        "ask_caller",
        "--output",
        "json",
        "--prompt",
        "brief",
      ],
      false,
    );
    const open = await pending();
    expect(open.callerTools?.ask_caller.state).toBe("available");
    expect(open.callerTools?.brief.state).toBe("unavailable");
    const answer = [
      "sessions",
      "answer",
      open.id,
      "--question-id",
      open.questionId ?? "",
      "--choose",
      "B",
    ];
    expect((await start(answer, false, "wrong-caller"))[0]).not.toBe(0);
    if (late) await Bun.sleep(15_500);
    const [answerCode, , answerError] = await start(answer, false);
    expect(answerCode, answerError).toBe(0);
    const [code, , error] = await run;
    expect(code, error).toBe(0);
    const history = await questions(open.id);
    expect(history[0]?.answer?.delivery).toBe(
      late ? "follow_up" : "tool_result",
    );
    const turns = await json<TurnsSnapshot>(["sessions", "turns", open.id]);
    expect(
      turns.turns.filter((turn) => turn.answersQuestionId === open.questionId),
    ).toHaveLength(late ? 1 : 0);
  },
  scaled(30_000),
);

test(
  "production fresh dispatch rejects unqualified required tools before prompting",
  async () => {
    await installProductionFixture([{ prompt: "brief", text: "must not run" }]);
    for (const [mode, required] of [
      ["deny", "ask_caller"],
      ["caller", "brief"],
    ]) {
      const [code, output] = await start(
        [
          "dispatch",
          "codex",
          "--installed-only",
          "--permission-mode",
          mode,
          "--require-tool",
          required,
          "--output",
          "json",
          "--prompt",
          "brief",
        ],
        false,
      );
      expect(code).toBe(1);
      expect(JSON.parse(output)).toMatchObject({
        promptDelivered: false,
        failure: {
          code: "required_tool_unavailable",
          tools: { [required]: "unverified_profile" },
        },
      });
    }
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ maxPendingQuestions: 0 }),
    );
    const [code, output] = await start(
      [
        "dispatch",
        "codex",
        "--installed-only",
        "--permission-mode",
        "caller",
        "--require-tool",
        "ask_caller",
        "--output",
        "json",
        "--prompt",
        "brief",
      ],
      false,
    );
    expect(code).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      promptDelivered: false,
      callerTools: { progress: { state: "available" } },
      failure: { tools: { ask_caller: "question_admission_disabled" } },
    });
  },
  scaled(20_000),
);

test.each(["load", "resume"] as const)(
  "production session/%s keeps ask_caller unavailable",
  async (entryPoint) => {
    await installProductionFixture(
      [{ prompt: "opening", text: "open" }],
      entryPoint,
    );
    const [opened, live, openError] = await start(
      [
        "dispatch",
        "codex",
        "--installed-only",
        "--permission-mode",
        "caller",
        "--output",
        "json",
        "--prompt",
        "opening",
      ],
      false,
    );
    expect(opened, openError).toBe(0);
    const { sessionId } = JSON.parse(live);
    await installProductionFixture(
      [
        {
          prompt: "reopen",
          text: "resumed",
          ...(entryPoint === "load" && {
            toolCalls: [
              {
                name: "progress",
                arguments: { phase: "reopened" },
                contains: "accepted",
              },
            ],
          }),
        },
      ],
      entryPoint,
    );
    const [reopened, output, error] = await start(
      [
        "sessions",
        "resume",
        sessionId,
        "--installed-only",
        "--permission-mode",
        "caller",
        "--output",
        "json",
        "--prompt",
        "reopen",
      ],
      false,
    );
    expect(reopened, error).toBe(0);
    expect(JSON.parse(output)).toMatchObject({
      callerTools: {
        ask_caller: { state: "unavailable", reason: "unverified_profile" },
        brief: { state: "unavailable" },
        progress: {
          state: entryPoint === "load" ? "available" : "unavailable",
        },
      },
    });
  },
  scaled(15_000),
);

test("the installed resolver qualifies receipt-backed Codex identity and rejects recorded or configured impostors", async () => {
  const prior = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  const registryId = "codex-acp";
  const profile = {
    installedOnly: true,
    name: "@agentclientprotocol/codex-acp",
    version: "2.15.0",
    permissionMode: "caller" as const,
    entryPoint: "session/new",
    protocolVersion: 1,
    sdkVersion: "1.9.0",
  };
  try {
    const path = join(home, "adapters", registryId, "active.json");
    await mkdir(join(path, ".."), { recursive: true });
    const receipt = {
      command: process.execPath,
      args: [adapter],
      env: {},
      version: "2.15.0",
    };
    for (const managed of [undefined, true] as const) {
      await writeFile(path, JSON.stringify({ ...receipt, managed }));
      const target = await installedTarget("codex", cwd);
      expect(target.registryId).toBe(registryId);
      const fresh = await installedAdapter(target, cwd);
      expect(fresh.launcher.registryId).toBeUndefined();
      expect(fresh.launcher.source).toBe(
        managed ? "managed" : "registry-install",
      );
      expect(qualifiedCallerTools({ ...profile, ...fresh })).toEqual(
        managed ? [] : ["progress"],
      );
      const reopened = await installedAdapter(
        target,
        cwd,
        fresh.launcher,
        registryId,
      );
      expect(
        qualifiedCallerTools({
          ...profile,
          ...reopened,
          entryPoint: "session/load",
        }),
      ).toEqual(managed ? [] : ["progress"]);
      for (const source of [undefined, "different-registry-entry"]) {
        const foreign = await installedAdapter(
          target,
          cwd,
          fresh.launcher,
          source,
        );
        expect(qualifiedCallerTools({ ...profile, ...foreign })).toEqual([]);
      }
      const forged = await installedAdapter(
        target,
        cwd,
        {
          ...fresh.launcher,
          registryId,
          args: ["--other-binary-mode"],
        },
        registryId,
      );
      expect(qualifiedCallerTools({ ...profile, ...forged })).toEqual([]);
    }
    const before = await installedAdapter(
      await installedTarget("codex", cwd),
      cwd,
    );
    await writeFile(path, JSON.stringify({ ...receipt, version: "2.15.1" }));
    expect(
      await currentInstalledRegistryIdentity(
        before.installedRegistryId,
        before.launcher,
      ),
    ).toBeUndefined();
    const config = join(cwd, ".acpxrc.json");
    await writeFile(
      config,
      JSON.stringify({
        agents: {
          codex: { argv: [receipt.command, ...receipt.args], registryId },
        },
      }),
    );
    await expect(
      installedAdapter(await installedTarget("codex", cwd), cwd),
    ).rejects.toMatchObject({ failure: { code: "target_not_installed" } });
    await writeFile(
      config,
      JSON.stringify({
        agents: { codex: { argv: [receipt.command, ...receipt.args] } },
      }),
    );
    const overridden = await installedAdapter(
      await installedTarget("codex", cwd),
      cwd,
    );
    expect(overridden.launcher.source).toBe("worktree-override");
    expect(overridden.installedRegistryId).toBeUndefined();
    expect(
      qualifiedCallerTools({
        ...profile,
        ...overridden,
        launcher: {
          ...overridden.launcher,
          registryId,
          version: "2.15.0",
          source: "registry-install",
        },
      }),
    ).toEqual([]);
  } finally {
    if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = prior;
  }
});

test
  .skipIf(process.platform !== "linux")
  .each(["admission", "answer"] as const)(
  "a killed writer recovers synced %s before projection without redelivery",
  async (cut) => {
    const prior = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    const questionId = randomUUID();
    const receiptId = randomUUID();
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const source = `
      import { startSession } from ${JSON.stringify(resolve(import.meta.dir, "../../src/sessions.ts"))};
      import { openTurnJournal } from ${JSON.stringify(resolve(import.meta.dir, "../../src/turn-journal.ts"))};
      const { cwd, questionId, receiptId, question, cut } = JSON.parse(process.argv[1]);
      const record = await startSession("codex", cwd, null);
      const journal = await openTurnJournal(record.id);
      const at = new Date().toISOString();
      await journal.start("brief");
      const enriched = { ...question, id: questionId, at, deadline: new Date(Date.now() + 300000).toISOString(), attachments: [], sessionContext: { brief: "brief" } };
      await record.initializeCallerState();
      const seq = await journal.admitQuestion(enriched, 1);
      if (cut === "answer") {
        await record.setQuestions([{ question: enriched }], true, seq);
        await journal.answerToolResult({questionId, receiptId, at, answerer:"caller", delivery:"tool_result", autoApplied: false, choices:["A"], attachments:[]}, 1);
      }
      console.log(record.id);
      await Bun.sleep(20000);
    `;
      const writer = Bun.spawn(
        [
          process.execPath,
          "-e",
          source,
          JSON.stringify({
            cwd,
            cut,
            questionId,
            receiptId,
            question: readQuestion(question).question,
          }),
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, LOSOFT_TAUBE_HOME: home },
        },
      );
      child = writer;
      const reader = writer.stdout.getReader();
      const line = await reader.read();
      reader.releaseLock();
      const id = Buffer.from(line.value ?? [])
        .toString("utf8")
        .trim();
      if (!id) throw new Error(await new Response(writer.stderr).text());
      expect(id).toMatch(/^[a-f0-9-]{36}$/);
      const path = join(home, "sessions", `${id}.json`);
      expect(
        JSON.parse(await readFile(path, "utf8")).session.eventWatermark,
      ).toBe(cut === "answer" ? 1 : 0);
      writer.kill("SIGKILL");
      await writer.exited;
      const recovered = await persistOrphan(path, id);
      expect(recovered).toMatchObject({
        eventWatermark: 2,
        questions: [
          cut === "answer"
            ? { answer: { receiptId } }
            : { question: { id: questionId } },
        ],
      });
      expect(recovered?.questionPending).toBeUndefined();
      expect(await persistOrphan(path, id)).toEqual(recovered);
      const events = await readCallerEvents(id, 2);
      expect(events).toHaveLength(2);
      if (cut === "admission") {
        const terminal = JSON.parse(await readFile(path, "utf8"));
        terminal.session.eventWatermark = 0;
        delete terminal.session.questions;
        await writeFile(path, JSON.stringify(terminal));
        expect(await persistOrphan(path, id)).toEqual(recovered);
        expect(await readCallerEvents(id, 2)).toEqual(events);
        const [code, output, error] = await start([
          "sessions",
          "watch",
          "--id",
          id,
          "--all",
        ]);
        expect(code, error).toBe(0);
        const stream = output
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(
          stream.filter((event) => event.type === "question_closed"),
        ).toHaveLength(1);
        expect(JSON.stringify(stream)).not.toContain("Readable diagnostics");
      }
    } finally {
      child?.kill();
      await child?.exited;
      if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = prior;
    }
  },
);

test(
  "an answer keeps its reserved position alongside sixteen ordinary messages",
  async () => {
    const ordinary = Array.from(
      { length: 16 },
      (_, index) => `ordinary ${index}`,
    );
    await scenario([
      {
        prompt: "brief",
        text: "initial only",
        delayMs: 2000,
        toolCalls: [
          { name: "ask_caller", arguments: question, contains: "pending" },
        ],
      },
      ...ordinary.map((prompt) => ({ prompt, text: "ordinary reply" })),
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "final correlated reply",
      },
    ]);
    const run = start([
      "dispatch",
      "codex",
      "--prompt",
      "brief",
      "--output",
      "json",
    ]);
    const prior = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    try {
      const open = await pending();
      for (const prompt of ordinary) await sendSessionMessage(open.id, prompt);
      await expect(sendSessionMessage(open.id, "overflow")).rejects.toThrow(
        "declined",
      );
      await Bun.sleep(550);
      const input = {
        type: "answer" as const,
        questionId: open.questionId ?? "",
        actor: {
          host: "grok",
          conversationId: "fixture",
          dispatcher: "caller",
        },
        answerer: "grok:fixture",
        input: { choices: ["A"] },
      };
      const [receipt, retry] = await Promise.all([
        sendQuestionAnswer(open.id, input),
        sendQuestionAnswer(open.id, input),
      ]);
      expect(retry).toBe(receipt);
      const [code, out, err] = await run;
      expect(code, err).toBe(0);
      expect(JSON.parse(out).finalResponse).toBe("final correlated reply");
      const history = await json<TurnsSnapshot>(["sessions", "turns", open.id]);
      expect(history.turns).toHaveLength(18);
      expect(
        history.turns.filter(
          (turn) => turn.answersQuestionId === open.questionId,
        ),
      ).toHaveLength(1);
      expect(
        history.turns.filter(
          (turn) => turn.finalResponse === "final correlated reply",
        ),
      ).toHaveLength(1);
    } finally {
      if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = prior;
    }
  },
  scaled(15_000),
);

test("disabled question admission leaves progress available and rejects a required question before prompting", async () => {
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ maxPendingQuestions: 0 }),
  );
  await scenario([
    {
      prompt: "brief",
      text: "done",
      toolCalls: [{ name: "progress", arguments: { phase: "validate" } }],
    },
  ]);
  const args = ["dispatch", "codex", "--prompt", "brief", "--output", "json"];
  const [failed, output] = await start([
    ...args,
    "--require-tool",
    "ask_caller",
  ]);
  expect(failed).not.toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    failure: { code: "required_tool_unavailable" },
    promptDelivered: false,
  });
  const result = await json<SessionRecord>([
    ...args,
    "--require-tool",
    "progress",
  ]);
  expect(result.callerTools?.ask_caller).toEqual({
    state: "unavailable",
    reason: "question_admission_disabled",
  });
  expect(result.callerTools?.progress.state).toBe("available");
  expect(result.progress?.phase).toBe("validate");
});

test("multi-choice answers round-trip in one correlated turn", async () => {
  await scenario([
    {
      prompt: "brief",
      text: "initial",
      toolCalls: [
        {
          name: "ask_caller",
          contains: "pending",
          arguments: {
            ...question,
            kind: "multi",
            recommendation: { ids: ["A", "B"], why: "Both apply" },
          },
        },
      ],
    },
    { prompt: "Caller answer for question ", promptPrefix: true, text: "done" },
  ]);
  const run = start([
    "dispatch",
    "codex",
    "--prompt",
    "brief",
    "--output",
    "json",
  ]);
  const open = await pending();
  await Bun.sleep(550);
  await json([
    "sessions",
    "answer",
    open.id,
    "--question-id",
    open.questionId ?? "",
    "--choose",
    "A,B",
  ]);
  expect((await run)[0]).toBe(0);
  expect((await questions(open.id))[0].answer?.choices).toEqual(["A", "B"]);
});

test("stopping after queued acceptance discards delivery and removes the private answer endpoint", async () => {
  await scenario([
    {
      prompt: "brief",
      text: "interrupted",
      delayMs: 3000,
      toolCalls: [
        { name: "ask_caller", arguments: question, contains: "pending" },
      ],
    },
  ]);
  const run = start([
    "dispatch",
    "codex",
    "--prompt",
    "brief",
    "--output",
    "json",
  ]);
  const open = await pending();
  await Bun.sleep(575);
  const answer = [
    "sessions",
    "answer",
    open.id,
    "--question-id",
    open.questionId ?? "",
    "--choose",
    "B",
  ];
  const receipt = await json<{ receiptId: string }>(answer);
  await json(["sessions", "stop", open.id]);
  await run;
  expect(
    await Bun.file(join(home, "questions", `${open.id}.json`)).exists(),
  ).toBe(false);
  const turns = await json<TurnsSnapshot>(["sessions", "turns", open.id]);
  expect(turns.messages).toContainEqual(
    expect.objectContaining({
      messageId: receipt.receiptId,
      status: "discarded",
      promptDelivered: false,
    }),
  );
  expect(
    turns.turns.filter((turn) => turn.answersQuestionId === open.questionId),
  ).toHaveLength(0);
  expect(await json<typeof receipt>(answer)).toEqual(receipt);
});

test("concurrent stop and answer settle a question once without delivering a new turn", async () => {
  await scenario([
    {
      prompt: "brief",
      text: "interrupted",
      delayMs: 3000,
      toolCalls: [
        { name: "ask_caller", arguments: question, contains: "pending" },
      ],
    },
  ]);
  const run = start([
    "dispatch",
    "codex",
    "--prompt",
    "brief",
    "--output",
    "json",
  ]);
  const open = await pending();
  await Bun.sleep(575);
  const [answer] = await Promise.all([
    start([
      "sessions",
      "answer",
      open.id,
      "--question-id",
      open.questionId ?? "",
      "--choose",
      "B",
    ]),
    json(["sessions", "stop", open.id]),
  ]);
  await run;
  const persisted = JSON.parse(
    await readFile(join(home, "sessions", `${open.id}.json`), "utf8"),
  ).session;
  expect(persisted.eventWatermark).toBe(2);
  expect(persisted.questionPending).toBeUndefined();
  const [turns, history] = await Promise.all([
    json<TurnsSnapshot>(["sessions", "turns", open.id]),
    questions(open.id),
  ]);
  expect(
    turns.runEvents?.filter(
      (event) =>
        event.type === "question_answered" || event.type === "question_closed",
    ),
  ).toHaveLength(1);
  if (answer[0] === 0) expect(history[0].answer?.choices).toEqual(["B"]);
  expect(
    turns.turns.filter((turn) => turn.answersQuestionId === open.questionId),
  ).toHaveLength(0);
  expect(
    await Bun.file(join(home, "questions", `${open.id}.json`)).exists(),
  ).toBe(false);
});

test("a detached session exposes pending and verified registration without changing execution status", async () => {
  const steps = [
    {
      prompt: "brief",
      text: "done",
      delayMs: 1200,
      toolCalls: [
        { name: "progress" as const, arguments: { phase: "validate" } },
      ],
    },
  ];
  await scenario(steps);
  await writeFile(
    join(root, "scenario.json"),
    JSON.stringify({ steps, registrationDelayMs: 1200 }),
  );
  const receipt = await json<{ sessionId: string }>([
    "dispatch",
    "codex",
    "--detach",
    "--prompt",
    "brief",
    "--require-tool",
    "progress",
  ]);
  const watch = start(["sessions", "watch", "--id", receipt.sessionId]);
  let pending: SessionRecord | undefined;
  for (let attempt = 0; attempt < 30 && !pending; attempt++) {
    const row = await current();
    if (row?.callerTools?.progress.state === "pending") pending = row;
    else await Bun.sleep(20);
  }
  expect(pending?.status).toBe("running");
  const [code, output, error] = await watch;
  expect(code, error).toBe(0);
  const events = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(
    events.some((event) => {
      const rows = event.type === "snapshot" ? event.sessions : [event.session];
      return rows.some(
        (row: SessionRecord | undefined) =>
          row?.status === "running" &&
          row.callerTools?.progress.state === "available",
      );
    }),
  ).toBe(true);
  expect((await current()).progress?.phase).toBe("validate");
});

test.each(["question", "permission", "concurrent"] as const)(
  "a live %s reply cannot settle the other caller channel",
  async (first) => {
    await scenario([
      {
        prompt: "brief",
        text: "permission allowed",
        permission: true,
        toolCalls: [
          { name: "ask_caller", arguments: question, contains: "pending" },
        ],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "final answer",
      },
    ]);
    const result = start([
      "dispatch",
      "codex",
      "--permission-mode",
      "caller",
      "--prompt",
      "brief",
      "--output",
      "json",
    ]);
    const open = await pending();
    const id = open.id;
    const permission = await json<{ requests: { requestId: string }[] }>([
      "sessions",
      "permissions",
      id,
      "--wait",
    ]);
    expect(permission.requests).toHaveLength(1);
    const [request] = permission.requests;
    const answer = [
      "sessions",
      "answer",
      id,
      "--question-id",
      open.questionId ?? "",
      "--choose",
      "B",
    ];
    const approve = [
      "sessions",
      "permission",
      id,
      request.requestId,
      "--option",
      "allow",
    ];
    if (first === "question") {
      await json(answer);
      expect((await current()).permissionPending).toBe(true);
      expect((await questions(id))[0].answer?.choices).toEqual(["B"]);
      await json(approve);
    } else if (first === "permission") {
      await json(approve);
      expect((await questions(id))[0].answer).toBeUndefined();
      await json(answer);
    } else {
      await Promise.all([json(answer), json(approve)]);
    }
    const [code, output, error] = await result;
    expect(code, error).toBe(0);
    expect(JSON.parse(output).finalResponse).toBe("final answer");
    const turns = await json<TurnsSnapshot>(["sessions", "turns", id]);
    expect(
      turns.turns.filter((turn) => turn.answersQuestionId === open.questionId),
    ).toHaveLength(1);
    expect(
      turns.turns
        .flatMap((turn) => turn.events ?? [])
        .filter((event) => event.type === "permission"),
    ).toHaveLength(1);
  },
  scaled(15_000),
);

test(
  "rapid question cycles preserve one ordered lifecycle per turn across reconnect",
  async () => {
    const turn = {
      name: "ask_caller" as const,
      arguments: question,
      contains: "pending",
    };
    await scenario([
      { prompt: "brief", text: "one", toolCalls: [turn] },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "two",
        toolCalls: [turn],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "three",
        toolCalls: [turn],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "final",
        toolCalls: [
          { ...turn, contains: "session question limit", isError: true },
        ],
      },
    ]);
    const run = start([
      "dispatch",
      "codex",
      "--prompt",
      "brief",
      "--output",
      "json",
    ]);
    let open = await pending();
    const id = open.id;
    const ids = [];
    for (let turnIndex = 0; turnIndex < 3; turnIndex++) {
      const questionId = open.questionId ?? "";
      expect(questionId).not.toBe("");
      ids.push(questionId);
      await Bun.sleep(550);
      await json([
        "sessions",
        "answer",
        id,
        "--question-id",
        questionId,
        "--choose",
        "B",
      ]);
      if (turnIndex < 2) {
        for (let attempt = 0; attempt < 40; attempt++) {
          const next = await current();
          if (next.questionPending && next.questionId !== questionId) {
            open = next;
            break;
          }
          await Bun.sleep(20);
        }
      }
    }
    expect(new Set(ids).size).toBe(3);
    const [code, output, error] = await run;
    expect(code, error).toBe(0);
    expect(JSON.parse(output).finalResponse).toBe("final");
    const [watchCode, lines, watchError] = await start([
      "sessions",
      "watch",
      "--id",
      id,
    ]);
    expect(watchCode, watchError).toBe(0);
    const events = lines
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(
        (entry) =>
          entry.type === "question_asked" || entry.type === "question_answered",
      );
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(events.map((event) => event.questionId)).toEqual(
      ids.flatMap((id) => [id, id]),
    );
    const turns = await json<TurnsSnapshot>(["sessions", "turns", id]);
    expect(turns.turns.slice(1).map((turn) => turn.answersQuestionId)).toEqual(
      ids,
    );
  },
  scaled(20_000),
);

async function settleBeforeInterrupt(
  accepted: boolean,
  deadline: string | undefined,
  answer: string[],
  id: string,
) {
  if (accepted && !deadline) await json(answer);
  if (accepted && deadline) {
    for (let attempt = 0; attempt < 25; attempt++) {
      if ((await questions(id))[0].answer?.autoApplied) break;
      await Bun.sleep(25);
    }
    expect((await questions(id))[0].answer?.autoApplied).toBe(true);
  }
}

const questionInterruptCases = [
  {
    name: "redirect",
    disposition: "redirected",
    ignore: false,
    accepted: false,
    deadline: undefined,
  },
  {
    name: "redirect after accepted answer",
    disposition: "redirected",
    ignore: false,
    accepted: true,
    deadline: undefined,
  },
  {
    name: "redirect after automatic answer",
    disposition: "redirected",
    ignore: false,
    accepted: true,
    deadline: "1s",
  },
  {
    name: "redirect before explicit deadline",
    disposition: "redirected",
    ignore: false,
    accepted: false,
    deadline: "10s",
  },
  {
    name: "forced stop",
    disposition: "forced_stop",
    ignore: true,
    accepted: false,
    deadline: undefined,
  },
  {
    name: "forced stop after accepted answer",
    disposition: "forced_stop",
    ignore: true,
    accepted: true,
    deadline: undefined,
  },
  {
    name: "forced stop after automatic answer",
    disposition: "forced_stop",
    ignore: true,
    accepted: true,
    deadline: "1s",
  },
];

test.each(
  questionInterruptCases.flatMap((entry) =>
    [true, false].map((canContinue) => ({ ...entry, canContinue })),
  ),
)(
  "interrupt settles its question exactly once ($name / canContinue=$canContinue)",
  async ({ disposition, ignore, accepted, deadline, canContinue }) => {
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ defaults: { interruptNote: false } }),
    );
    await scenario([
      {
        prompt: "brief",
        text: "original",
        delayMs: 3500,
        onCancel: ignore ? "ignore" : "cancelled",
        toolCalls: [
          {
            name: "ask_caller",
            arguments: { ...question, canContinue },
            contains: "pending",
          },
        ],
      },
      ...(ignore ? [] : [{ prompt: "replacement", text: "replacement reply" }]),
    ]);
    const run = start([
      "dispatch",
      "codex",
      "--prompt",
      "brief",
      "--output",
      "json",
      ...(deadline ? ["--question-deadline", deadline] : []),
    ]);
    const open = await pending();
    await Bun.sleep(575);
    const answer = [
      "sessions",
      "answer",
      open.id,
      "--question-id",
      open.questionId ?? "",
      "--choose",
      "B",
    ];
    await settleBeforeInterrupt(accepted, deadline, answer, open.id);
    const interrupt = [
      "sessions",
      "send",
      open.id,
      "--interrupt",
      "--prompt",
      "replacement",
      "--discard-queued",
    ];
    if (ignore) interrupt.push("--force", "--interrupt-timeout-ms", "120");
    const [sendCode, output, error] = await start(interrupt);
    expect(sendCode, error).toBe(ignore ? 2 : 0);
    expect(JSON.parse(output).status).toBe(
      disposition === "forced_stop" ? "forced_stop" : "delivered",
    );
    await run;
    const turns = await json<TurnsSnapshot>(["sessions", "turns", open.id]);
    expect(turns.runEvents).toContainEqual(
      expect.objectContaining({
        type: accepted ? "question_answered" : "question_closed",
        questionId: open.questionId,
        ...(accepted ? {} : { reason: "cancelled" }),
      }),
    );
    expect(
      turns.runEvents?.filter(
        (item) =>
          item.type === "question_answered" || item.type === "question_closed",
      ),
    ).toHaveLength(1);
    expect(
      turns.turns.filter((turn) => turn.answersQuestionId === open.questionId),
    ).toHaveLength(0);
    if (!accepted) expect((await start(answer))[0]).not.toBe(0);
  },
  scaled(15_000),
);

test(
  "an overdue recommendation resumes after the original turn wins the interrupt",
  async () => {
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ defaults: { interruptNote: false } }),
    );
    await scenario([
      {
        prompt: "brief",
        text: "original",
        delayMs: 1800,
        onCancel: "ignore",
        toolCalls: [
          { name: "ask_caller", arguments: question, contains: "pending" },
        ],
      },
      { prompt: "replacement", text: "ordinary continuation" },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "recommended continuation",
      },
    ]);
    const run = start([
      "dispatch",
      "codex",
      "--prompt",
      "brief",
      "--output",
      "json",
      "--question-deadline",
      "1s",
    ]);
    const open = await pending();
    const [sendCode, output, error] = await start([
      "sessions",
      "send",
      open.id,
      "--interrupt",
      "--prompt",
      "replacement",
      "--interrupt-timeout-ms",
      "5000",
    ]);
    expect(sendCode, error).toBe(0);
    expect(JSON.parse(output).status).toBe("queued");
    const [code, reply, stderr] = await run;
    expect(code, stderr).toBe(0);
    expect(JSON.parse(reply).finalResponse).toBe("recommended continuation");
    const [entry] = await questions(open.id);
    expect(entry.answer).toMatchObject({ autoApplied: true, choices: ["A"] });
    const result = await json<TurnsSnapshot>(["sessions", "turns", open.id]);
    expect(result.turns.map((turn) => turn.finalResponse)).toEqual([
      "original",
      "ordinary continuation",
      "recommended continuation",
    ]);
    expect(
      result.runEvents?.filter(
        (item) =>
          item.type === "question_answered" || item.type === "question_closed",
      ),
    ).toHaveLength(1);
  },
  scaled(15_000),
);
