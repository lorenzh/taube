import { describe, expect, test } from "bun:test";
import { client, RequestError } from "@agentclientprotocol/sdk";
import { createTestAgent, type TestScenario } from "../src/test-acp.ts";

function open(scenario?: unknown) {
  const texts: string[] = [];
  const connection = client()
    .onNotification("session/update", ({ params: { update } }) => {
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text"
      )
        texts.push(update.content.text);
    })
    .connect(createTestAgent(scenario as TestScenario));
  const { agent } = connection;
  const session = async () =>
    (await agent.request("session/new", { cwd: "/", mcpServers: [] }))
      .sessionId;
  const prompt = (sessionId: string, ...blocks: string[]) =>
    agent.request("session/prompt", {
      sessionId,
      prompt: blocks.map((text) => ({ type: "text" as const, text })),
    });
  return { agent, connection, texts, session, prompt };
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(RequestError);
  return error as RequestError;
}

describe("test-acp scenario validation", () => {
  const step = (fields: object) => ({ steps: [{ prompt: "p", ...fields }] });

  const cases: [string, unknown, string][] = [
    ["a non-object scenario", null, "A scenario must contain a steps array."],
    ["an array scenario", [], "A scenario must contain a steps array."],
    [
      "an unknown scenario key",
      { steps: [], extra: 1 },
      'Scenario has unknown property "extra".',
    ],
    ["missing steps", {}, "A scenario must contain a steps array."],
    [
      "a non-object step",
      { steps: ["p"] },
      "Scenario step 1 needs a prompt string.",
    ],
    [
      "an unknown step key",
      step({ text: "t", other: 1 }),
      'Scenario step 1 has unknown property "other".',
    ],
    [
      "a missing prompt",
      { steps: [{ text: "t" }] },
      "Scenario step 1 needs a prompt string.",
    ],
    [
      "an unknown error key",
      step({ error: { code: 1, message: "m", data: 1 } }),
      'Scenario step 1 error has unknown property "data".',
    ],
    ...[-1, 1.5, 10_001, "5", null].map(
      (delayMs): [string, unknown, string] => [
        `delayMs ${JSON.stringify(delayMs)}`,
        step({ text: "t", delayMs }),
        "Scenario step 1 needs an integer delayMs from 0 to 10000.",
      ],
    ),
    [
      "no reply",
      step({}),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "text and chunks",
      step({ text: "t", chunks: ["c"] }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "text and error",
      step({ text: "t", error: { code: 1, message: "m" } }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "chunks and error",
      step({ chunks: ["c"], error: { code: 1, message: "m" } }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "a non-string chunk",
      step({ chunks: ["c", 1] }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "non-array chunks",
      step({ chunks: "c" }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "a non-string text",
      step({ text: 1 }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "an unsafe error code",
      step({ error: { code: 2 ** 53, message: "m" } }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "a string error code",
      step({ error: { code: "1", message: "m" } }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "a missing error message",
      step({ error: { code: 1 } }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "a non-object error",
      step({ error: "m" }),
      "Scenario step 1 needs exactly one of text, chunks, or error.",
    ],
    [
      "a later invalid step",
      { steps: [{ prompt: "a", text: "t" }, { prompt: 2 }] },
      "Scenario step 2 needs a prompt string.",
    ],
  ];
  test.each(cases)("rejects %s", (_name, scenario, message) => {
    expect(() => createTestAgent(scenario as TestScenario)).toThrow(
      new Error(message),
    );
  });

  test("accepts each reply kind and the delay range", () => {
    expect(() =>
      createTestAgent({
        steps: [
          { prompt: "a", text: "t" },
          { prompt: "b", chunks: [] },
          { prompt: "c", chunks: ["x", "y"], delayMs: 10_000 },
          { prompt: "d", error: { code: -1, message: "m" }, delayMs: 0 },
        ],
      }),
    ).not.toThrow();
  });
});

describe("test-acp prompts", () => {
  test("echoes text blocks without a scenario", async () => {
    const { connection, texts, session, prompt } = open();
    const id = await session();
    expect(await prompt(id, "one", "two")).toEqual({ stopReason: "end_turn" });
    expect(texts).toEqual(["test-acp: one\ntwo"]);
    connection.close();
  });

  test("rejects an unknown session", async () => {
    const { connection, prompt } = open();
    const error = await rejection(prompt("missing", "hi"));
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("Unknown test-acp session.");
    connection.close();
  });

  test("plays text, chunks and error steps in order", async () => {
    const { connection, texts, session, prompt } = open({
      steps: [
        { prompt: "a", text: "first" },
        { prompt: "b", chunks: ["x", "y"] },
        { prompt: "c", error: { code: -32042, message: "scripted" } },
      ],
    });
    const id = await session();
    expect(await prompt(id, "a")).toEqual({ stopReason: "end_turn" });
    expect(await prompt(id, "b")).toEqual({ stopReason: "end_turn" });
    const error = await rejection(prompt(id, "c"));
    expect(error.code).toBe(-32042);
    expect(error.message).toContain("scripted");
    expect(texts).toEqual(["first", "x", "y"]);
    const done = await rejection(prompt(id, "d"));
    expect(done.message).toContain("The scenario has no more steps.");
    connection.close();
  });

  test("rejects a prompt that does not match the next step", async () => {
    const { connection, session, prompt } = open({
      steps: [
        { prompt: "a", text: "t" },
        { prompt: "b", text: "u" },
      ],
    });
    const id = await session();
    await prompt(id, "a");
    const error = await rejection(prompt(id, "x"));
    expect(error.message).toContain("Prompt does not match scenario step 2.");
    // A mismatch does not consume the step.
    expect(await prompt(id, "b")).toEqual({ stopReason: "end_turn" });
    connection.close();
  });

  test("rejects a second prompt while one is active", async () => {
    const { connection, session, prompt } = open({
      steps: [{ prompt: "a", text: "t", delayMs: 200 }],
    });
    const id = await session();
    const first = prompt(id, "a");
    await Bun.sleep(20);
    const error = await rejection(prompt(id, "a"));
    expect(error.message).toContain("A prompt is already active.");
    expect(await first).toEqual({ stopReason: "end_turn" });
    connection.close();
  });

  test("cancels a delayed step", async () => {
    const { agent, connection, texts, session, prompt } = open({
      steps: [
        { prompt: "a", text: "late", delayMs: 10_000 },
        { prompt: "b", text: "next" },
      ],
    });
    const id = await session();
    const first = prompt(id, "a");
    await Bun.sleep(20);
    await agent.notify("session/cancel", { sessionId: id });
    expect(await first).toEqual({ stopReason: "cancelled" });
    expect(texts).toEqual([]);
    // The cancelled turn frees the session for the next step.
    expect(await prompt(id, "b")).toEqual({ stopReason: "end_turn" });
    connection.close();
  });
});

describe("test-acp interrupt scenarios", () => {
  test.each([
    [{ permission: "yes" }, "Scenario step 1 needs a boolean permission."],
    [
      { onCancel: "later" },
      "Scenario step 1 needs onCancel cancelled, ignore or error.",
    ],
  ])("rejects %j", (fields, message) => {
    expect(() =>
      createTestAgent({
        steps: [{ prompt: "p", text: "t", ...fields }],
      } as unknown as TestScenario),
    ).toThrow(new Error(message));
  });

  test("a step that ignores its cancel ends its turn normally", async () => {
    const { agent, connection, texts, session, prompt } = open({
      steps: [{ prompt: "a", text: "late", delayMs: 300, onCancel: "ignore" }],
    });
    const id = await session();
    const first = prompt(id, "a");
    await Bun.sleep(20);
    await agent.notify("session/cancel", { sessionId: id });
    expect(await first).toEqual({ stopReason: "end_turn" });
    expect(texts).toEqual(["late"]);
    connection.close();
  });

  test("a step can fail its cancelled prompt with -32800", async () => {
    const { agent, connection, session, prompt } = open({
      steps: [
        { prompt: "a", text: "late", delayMs: 10_000, onCancel: "error" },
      ],
    });
    const id = await session();
    const first = prompt(id, "a");
    await Bun.sleep(20);
    await agent.notify("session/cancel", { sessionId: id });
    const error = await rejection(first);
    expect(error.code).toBe(-32800);
    connection.close();
  });

  test("a permission step waits for the client's answer", async () => {
    const answers = ["allow", undefined];
    const requests: unknown[] = [];
    const connection = client()
      .onRequest("session/request_permission", ({ params }) => {
        requests.push(params.toolCall.kind);
        const optionId = answers.shift();
        return {
          outcome: optionId
            ? { outcome: "selected" as const, optionId }
            : { outcome: "cancelled" as const },
        };
      })
      .connect(
        createTestAgent({
          steps: [
            { prompt: "a", text: "allowed", permission: true },
            { prompt: "b", text: "never", permission: true },
          ],
        }),
      );
    const { sessionId } = await connection.agent.request("session/new", {
      cwd: "/",
      mcpServers: [],
    });
    const send = (text: string) =>
      connection.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      });
    expect(await send("a")).toEqual({ stopReason: "end_turn" });
    expect(await send("b")).toEqual({ stopReason: "cancelled" });
    expect(requests).toEqual(["fetch", "fetch"]);
    connection.close();
  });
});
