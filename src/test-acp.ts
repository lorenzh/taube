import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  type AgentApp,
  type AgentContext,
  agent,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";
import manifest from "../package.json" with { type: "json" };

type Reply =
  | { text: string; chunks?: never; error?: never }
  | { text?: never; chunks: readonly string[]; error?: never }
  | { text?: never; chunks?: never; error: { code: number; message: string } };

// How a step reacts to session/cancel: end the turn as cancelled (default),
// keep running until its reply, or fail the prompt with JSON-RPC -32800.
export type CancelBehavior = "cancelled" | "ignore" | "error";

export type TestScenario = {
  steps: readonly (Reply & {
    prompt: string;
    delayMs?: number;
    permission?: boolean;
    onCancel?: CancelBehavior;
  })[];
};

const maxDelayMs = 10_000;
const cancelBehaviors: readonly CancelBehavior[] = [
  "cancelled",
  "ignore",
  "error",
];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`${label} has unknown property ${JSON.stringify(key)}.`);
    }
  }
}

function readDelay(delayMs: unknown, label: string) {
  if (
    typeof delayMs !== "number" ||
    !Number.isInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > maxDelayMs
  ) {
    throw new Error(
      `${label} needs an integer delayMs from 0 to ${maxDelayMs}.`,
    );
  }
  return delayMs;
}

function isReplyError(
  error: unknown,
): error is { code: number; message: string } {
  return (
    isObject(error) &&
    typeof error.code === "number" &&
    Number.isSafeInteger(error.code) &&
    typeof error.message === "string"
  );
}

function readReply(
  { text, chunks, error }: Record<string, unknown>,
  label: string,
) {
  if (typeof text === "string" && chunks === undefined && error === undefined) {
    return { chunks: [text] };
  }
  const output = Array.isArray(chunks)
    ? Array.from<unknown>(chunks)
    : undefined;
  if (
    text === undefined &&
    error === undefined &&
    output?.every((chunk) => typeof chunk === "string")
  ) {
    return { chunks: output };
  }
  if (text === undefined && chunks === undefined && isReplyError(error)) {
    return { error: { code: error.code, message: error.message } };
  }
  throw new Error(`${label} needs exactly one of text, chunks, or error.`);
}

function readStep(step: unknown, index: number) {
  const label = `Scenario step ${index + 1}`;
  if (!isObject(step)) {
    throw new Error(`${label} needs a prompt string.`);
  }
  rejectUnknownKeys(
    step,
    ["prompt", "text", "chunks", "error", "delayMs", "permission", "onCancel"],
    label,
  );
  const { prompt, error, delayMs = 0, permission = false } = step;
  const { onCancel = "cancelled" } = step;
  if (typeof prompt !== "string") {
    throw new Error(`${label} needs a prompt string.`);
  }
  if (isObject(error)) {
    rejectUnknownKeys(error, ["code", "message"], `${label} error`);
  }
  if (typeof permission !== "boolean")
    throw new Error(`${label} needs a boolean permission.`);
  if (!cancelBehaviors.includes(onCancel as CancelBehavior))
    throw new Error(`${label} needs onCancel cancelled, ignore or error.`);
  return {
    prompt,
    delayMs: readDelay(delayMs, label),
    permission,
    onCancel: onCancel as CancelBehavior,
    ...readReply(step, label),
  };
}

function readSteps(scenario: unknown) {
  if (!isObject(scenario)) {
    throw new Error("A scenario must contain a steps array.");
  }
  rejectUnknownKeys(scenario, ["steps"], "Scenario");
  if (!Array.isArray(scenario.steps)) {
    throw new Error("A scenario must contain a steps array.");
  }
  return Array.from(scenario.steps, readStep);
}

type Step = ReturnType<typeof readStep>;
type TestSession = { next: number; active?: AbortController; step?: Step };

function nextStep(steps: readonly Step[], session: TestSession, text: string) {
  const step = steps[session.next];
  if (!step) {
    throw RequestError.invalidParams(
      undefined,
      "The scenario has no more steps.",
    );
  }
  if (step.prompt !== text) {
    throw RequestError.invalidParams(
      undefined,
      `Prompt does not match scenario step ${session.next + 1}.`,
    );
  }
  session.next += 1;
  return step;
}

// Asks the client for permission to fetch a URL, as an agent tool would.
async function requestPermission(client: AgentContext, sessionId: string) {
  const response = await client.request("session/request_permission", {
    sessionId,
    toolCall: {
      toolCallId: randomUUID(),
      title: "Fetch test page",
      kind: "fetch",
      status: "pending",
      rawInput: { url: "https://example.invalid/test-acp" },
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });
  return response.outcome;
}

async function playStep(
  client: AgentContext,
  sessionId: string,
  step: Step | undefined,
  text: string,
  turnSignal: AbortSignal,
) {
  if (step?.permission) {
    const outcome = await requestPermission(client, sessionId);
    turnSignal.throwIfAborted();
    if (outcome.outcome !== "selected" || outcome.optionId !== "allow")
      return { stopReason: "cancelled" as const };
  }
  if (step?.delayMs) {
    await setTimeout(step.delayMs, undefined, { signal: turnSignal });
  }
  turnSignal.throwIfAborted();
  if (step?.error) {
    throw new RequestError(step.error.code, step.error.message);
  }
  const messageId = randomUUID();
  for (const chunk of step?.chunks ?? [`test-acp: ${text}`]) {
    turnSignal.throwIfAborted();
    await client.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text: chunk },
      },
    });
  }
  return {
    stopReason: turnSignal.aborted
      ? ("cancelled" as const)
      : ("end_turn" as const),
  };
}

/** Create a local ACP agent for one connection. Call connect() to start it. */
export function createTestAgent(scenario?: TestScenario): AgentApp {
  const steps = scenario === undefined ? undefined : readSteps(scenario);
  const sessions = new Map<string, TestSession>();

  return agent({ name: "test-acp" })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "test-acp", version: manifest.version },
    }))
    .onRequest("session/new", () => {
      const sessionId = randomUUID();
      sessions.set(sessionId, { next: 0 });
      return { sessionId };
    })
    .onNotification("session/cancel", ({ params: { sessionId } }) => {
      const session = sessions.get(sessionId);
      if (session?.step?.onCancel !== "ignore") session?.active?.abort();
    })
    .onRequest(
      "session/prompt",
      async ({ client, signal, params: { sessionId, prompt } }) => {
        const session = sessions.get(sessionId);
        if (!session) {
          throw RequestError.invalidParams(
            undefined,
            "Unknown test-acp session.",
          );
        }
        if (session.active) {
          throw RequestError.invalidParams(
            undefined,
            "A prompt is already active.",
          );
        }
        const text = prompt
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        const step = steps && nextStep(steps, session, text);
        const active = new AbortController();
        session.active = active;
        session.step = step;
        const turnSignal = AbortSignal.any([signal, active.signal]);
        try {
          return await playStep(client, sessionId, step, text, turnSignal);
        } catch (error) {
          if (!turnSignal.aborted) throw error;
          if (step?.onCancel === "error")
            throw new RequestError(-32800, "Request cancelled");
          return { stopReason: "cancelled" };
        } finally {
          session.active = undefined;
          session.step = undefined;
        }
      },
    );
}
