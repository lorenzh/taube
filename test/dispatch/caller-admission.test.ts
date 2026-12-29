import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  briefAvailability,
  briefResultUpperBound,
} from "../../src/dispatch/brief-admission.ts";
import { callerMcp, toolResult } from "../../src/dispatch/caller-mcp.ts";
import { qualifiedCallerTools } from "../../src/dispatch/caller-profile.ts";
import { stampResult } from "../../src/dispatch/stateless-mcp.ts";
import {
  type AnswerRequest,
  openSessionChannel,
  questionEndpointPath,
  sendQuestionAnswer,
} from "../../src/session-channel.ts";
import {
  checkQuestionEnvelope,
  questionControlBytes,
  questionDeadline,
  readProgress,
  readQuestion,
  validateAnswer,
} from "../../src/sessions/question.ts";

const options = [
  { id: "A.1:x-_", label: "One", consequence: "First" },
  { id: "B", label: "Two", consequence: "Second" },
];
const common = { context: "Brief", finding: "Evidence", question: "Proceed?" };
const text = {
  ...common,
  kind: "text",
  recommendation: { text: "Proceed", why: "Ready" },
};
const single = {
  ...common,
  kind: "single",
  options,
  recommendation: { id: "B", why: "Ready" },
};
const multi = {
  ...common,
  kind: "multi",
  options,
  recommendation: { ids: ["A.1:x-_", "B"], why: "Ready" },
};

test("question recommendations and answer forms agree for each permitted kind", () => {
  for (const allowOther of [false, true]) {
    const t = readQuestion({ ...text, allowOther }).question;
    const s = readQuestion({ ...single, allowOther }).question;
    const m = readQuestion({ ...multi, allowOther }).question;
    expect(validateAnswer(t, { text: "Yes" }).text).toBe("Yes");
    expect(() => validateAnswer(t, { other: "No" })).toThrow();
    expect(validateAnswer(s, { choices: ["A.1:x-_"] }).choices).toEqual([
      "A.1:x-_",
    ]);
    expect(
      validateAnswer(m, { choices: ["B", "A.1:x-_"] }).choices,
    ).toHaveLength(2);
    expect(() => validateAnswer(s, { choices: ["A.1:x-_", "B"] })).toThrow();
    expect(() => validateAnswer(m, { choices: [] })).toThrow();
    for (const question of [s, m]) {
      expect(() => validateAnswer(question, { text: "yes" })).toThrow();
      expect(() => validateAnswer(question, { choices: ["Z"] })).toThrow();
      expect(() => validateAnswer(question, { choices: ["B", "B"] })).toThrow();
      if (allowOther)
        expect(validateAnswer(question, { other: "Third" }).other).toBe(
          "Third",
        );
      else expect(() => validateAnswer(question, { other: "Third" })).toThrow();
    }
  }
  expect(() => readQuestion({ ...text, options })).toThrow();
  expect(() =>
    readQuestion({ ...multi, recommendation: single.recommendation }),
  ).toThrow();
  expect(() =>
    readQuestion({
      ...multi,
      recommendation: { ids: ["B", "B"], why: "Ready" },
    }),
  ).toThrow();
  expect(() =>
    readQuestion({ ...single, options: [{ ...options[0], id: "-A" }] }),
  ).toThrow();
});

test("question fields and complete serialized envelopes use UTF-8 bytes", () => {
  expect(
    readQuestion({ ...text, context: "é".repeat(1024) }).question.context,
  ).toHaveLength(1024);
  expect(() =>
    readQuestion({ ...text, context: `${"é".repeat(1024)}x` }),
  ).toThrow("2048");
  const question = readQuestion(text).question;
  expect(
    validateAnswer(question, { text: "🙂".repeat(1024) }).text,
  ).toHaveLength(2048);
  expect(() =>
    validateAnswer(question, { text: `${"🙂".repeat(1024)}x` }),
  ).toThrow("4096");
  const padded = { text: `${'"'.repeat((questionControlBytes - 12) / 2)}x` };
  expect(Buffer.byteLength(JSON.stringify(padded))).toBe(questionControlBytes);
  expect(() => checkQuestionEnvelope(padded)).not.toThrow();
  expect(() => checkQuestionEnvelope({ text: `${padded.text}é` })).toThrow(
    "serialized",
  );
  expect(readProgress({ phase: "reading" }).step).toBeUndefined();
  expect(() => readProgress({ phase: "reading", step: 2, total: 1 })).toThrow();
});

const profile = {
  installedOnly: true,
  installedRegistryId: "codex-acp",
  permissionMode: "caller" as const,
  name: "@agentclientprotocol/codex-acp",
  version: "2.15.0",
  entryPoint: "session/new",
  protocolVersion: 1,
  sdkVersion: "1.9.0",
  launcher: {
    source: "registry-install" as const,
    command: "/fixture",
    args: [],
    version: "2.15.0",
  },
};

test("brief admission uses complete escaped result bytes and leaves progress independent", async () => {
  const opening = 'brief 🙂 \\ " \n';
  const exact = briefResultUpperBound(opening);
  expect(briefAvailability(opening)).toBe("unverified_profile");
  expect(briefAvailability(opening, exact)).toBeNull();
  expect(briefAvailability(opening, exact - 1)).toBe("brief_too_large");
  expect(briefAvailability(`${opening}é`, exact)).toBe("brief_too_large");
  expect(qualifiedCallerTools(profile, opening)).toEqual(["progress"]);
  expect(qualifiedCallerTools(profile, opening, exact)).toEqual([
    "progress",
    "brief",
  ]);
  expect(qualifiedCallerTools(profile, opening, exact - 1)).toEqual([
    "progress",
  ]);
  expect(
    qualifiedCallerTools(
      { ...profile, entryPoint: "session/resume" },
      opening,
      exact,
    ),
  ).toEqual([]);
  const worst = { text: `${"\\".repeat((questionControlBytes - 12) / 2)}x` };
  checkQuestionEnvelope(worst);
  const history = Array.from({ length: 3 }, () => ({
    question: worst,
    answer: worst,
  }));
  const encoded = stampResult(
    "tools/call",
    toolResult({ brief: opening, questions: history }),
    "taube-caller",
  );
  expect(
    Buffer.byteLength(JSON.stringify({ result: encoded })),
  ).toBeLessThanOrEqual(exact);
  const mcp = callerMcp({
    ask: true,
    onRegistered: async () => {},
    call: () => ({}),
  });
  const [{ serverId }] = mcp.advertise(["progress"], false, "brief_too_large");
  await mcp.handle({ serverId, method: "tools/list", requestId: "list" });
  expect(mcp.availability().progress.state).toBe("available");
  expect(mcp.availability().brief).toEqual({
    state: "unavailable",
    reason: "brief_too_large",
  });
  expect(() => mcp.require(["brief"])).toThrow();
});

test("cancellation and scope invalidation leave independently excluded tools unavailable", async () => {
  let invocations = 0;
  const reports: ReturnType<ReturnType<typeof callerMcp>["availability"]>[] =
    [];
  const mcp = callerMcp({
    ask: false,
    askUnavailableReason: "question_admission_disabled",
    onRegistered: async (status) => {
      reports.push(status);
    },
    call: () => {
      invocations++;
      return {};
    },
  });
  const [{ serverId }] = mcp.advertise(["progress"], false, "brief_too_large");
  expect(mcp.availability().progress.state).toBe("pending");
  const request = { serverId, method: "tools/list", requestId: "list" };
  expect(await mcp.handle(request, AbortSignal.abort())).toHaveProperty(
    "error.code",
    -32800,
  );
  expect(mcp.availability().progress.state).toBe("pending");
  await mcp.handle(request);
  await mcp.finishRegistration(new AbortController().signal);
  expect(reports.at(-1)).toMatchObject({
    progress: { state: "available", reason: null },
    ask_caller: { state: "unavailable", reason: "question_admission_disabled" },
    brief: { state: "unavailable", reason: "brief_too_large" },
  });
  const call = {
    ...request,
    method: "tools/call",
    params: { name: "progress" },
  };
  expect(await mcp.handle(call, AbortSignal.abort())).toHaveProperty(
    "error.code",
    -32800,
  );
  mcp.unsupported("registration_failed");
  expect(await mcp.handle(call)).toHaveProperty("error.code", -32602);
  expect(mcp.availability().progress).toEqual({
    state: "unavailable",
    reason: "registration_failed",
  });
  expect(invocations).toBe(0);
});

test("the authenticated answer broker accepts the exact UTF-8 envelope and rejects a one-byte overflow before admission", async () => {
  const prior = process.env.LOSOFT_TAUBE_HOME;
  const home = await mkdtemp(join(tmpdir(), "taube-envelope-"));
  process.env.LOSOFT_TAUBE_HOME = home;
  const id = randomUUID();
  const inputs: unknown[] = [];
  const broker = await openSessionChannel(
    id,
    (request) => {
      inputs.push(request);
      return true;
    },
    questionEndpointPath(id),
    true,
  );
  try {
    const input: AnswerRequest = {
      type: "answer",
      questionId: randomUUID(),
      answerer: "fixture",
      actor: { host: "codex", conversationId: "fixture", dispatcher: null },
      input: { text: 'é"\\' },
    };
    const original = input.input.text ?? "";
    const remaining =
      questionControlBytes - Buffer.byteLength(JSON.stringify(input));
    input.input.text = `${original}${"x".repeat(remaining)}`;
    expect(Buffer.byteLength(JSON.stringify(input))).toBe(questionControlBytes);
    expect(await sendQuestionAnswer(id, input)).toMatch(/^[a-f0-9-]{36}$/);
    input.input.text += "x";
    await expect(sendQuestionAnswer(id, input)).rejects.toMatchObject({
      code: "too_large",
    });
    expect(inputs).toHaveLength(1);
  } finally {
    await broker.close();
    if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = prior;
    await rm(home, { recursive: true, force: true });
  }
});

test("an explicit deadline accepts the inclusive one-second to fifteen-minute range", () => {
  expect(questionDeadline(undefined)).toBeUndefined();
  expect(questionDeadline("1000")).toBe(1000);
  expect(questionDeadline("900000")).toBe(900000);
  expect(questionDeadline("15m")).toBe(900000);
  expect(() => questionDeadline("999ms")).toThrow();
  expect(() => questionDeadline("900001")).toThrow();
});
