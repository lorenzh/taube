import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  type AgentApp,
  type AgentContext,
  agent,
  type McpServer,
  type MessageMcpResponse,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";
import manifest from "../package.json" with { type: "json" };
import { playGit } from "./dispatch/test-git.ts";
import { modernMeta, probeModernDiscovery } from "./dispatch/test-mcp.ts";
import { isRecord } from "./shared/record.ts";

type Reply =
  | { text: string; chunks?: never; error?: never }
  | { text?: never; chunks: readonly string[]; error?: never }
  | { text?: never; chunks?: never; error: { code: number; message: string } };

// How a step reacts to session/cancel: end the turn as cancelled (default),
// keep running until its reply, or fail the prompt with JSON-RPC -32800.
export type CancelBehavior = "cancelled" | "ignore" | "error";

export type TestScenario = {
  sessionEntryPoint?: "load" | "resume";
  rejectMcp?: boolean;
  modernDiscovery?: boolean;
  registrationDelayMs?: number;
  steps: readonly (Reply & {
    prompt: string;
    delayMs?: number;
    git?: "commit" | "detach" | "dirty";
    permission?: boolean;
    onCancel?: CancelBehavior;
    toolCalls?: readonly TestToolCall[];
    promptPrefix?: boolean;
  })[];
};

type TestToolCall = {
  name: "ask_caller" | "progress" | "brief";
  arguments?: Record<string, unknown>;
  contains?: string;
  isError?: boolean;
};

function readToolCalls(value: unknown): TestToolCall[] {
  if (!Array.isArray(value)) throw new Error("toolCalls must be an array.");
  return value.map((call: unknown) => {
    if (
      !isRecord(call) ||
      (call.name !== "ask_caller" &&
        call.name !== "progress" &&
        call.name !== "brief") ||
      (call.arguments !== undefined && !isRecord(call.arguments)) ||
      (call.contains !== undefined && typeof call.contains !== "string") ||
      (call.isError !== undefined && typeof call.isError !== "boolean")
    )
      throw new Error("Invalid scripted caller tool call.");
    return {
      name: call.name,
      arguments: call.arguments,
      contains: call.contains,
      isError: call.isError,
    };
  });
}
const maxDelayMs = 10_000;
const cancelBehaviors: readonly CancelBehavior[] = [
  "cancelled",
  "ignore",
  "error",
];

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
    isRecord(error) &&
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
  if (!isRecord(step)) {
    throw new Error(`${label} needs a prompt string.`);
  }
  rejectUnknownKeys(
    step,
    [
      "prompt",
      "text",
      "chunks",
      "error",
      "delayMs",
      "git",
      "permission",
      "onCancel",
      "toolCalls",
      "promptPrefix",
    ],
    label,
  );
  const { prompt, error, delayMs = 0, permission = false } = step;
  const { onCancel = "cancelled" } = step;
  if (typeof prompt !== "string") {
    throw new Error(`${label} needs a prompt string.`);
  }
  if (isRecord(error)) {
    rejectUnknownKeys(error, ["code", "message"], `${label} error`);
  }
  if (typeof permission !== "boolean")
    throw new Error(`${label} needs a boolean permission.`);
  if (!cancelBehaviors.includes(onCancel as CancelBehavior))
    throw new Error(`${label} needs onCancel cancelled, ignore or error.`);
  return {
    prompt,
    git: step.git,
    promptPrefix: step.promptPrefix === true,
    toolCalls: readToolCalls(step.toolCalls ?? []),
    delayMs: readDelay(delayMs, label),
    permission,
    onCancel: onCancel as CancelBehavior,
    ...readReply(step, label),
  };
}

function readSteps(scenario: unknown) {
  if (!isRecord(scenario)) {
    throw new Error("A scenario must contain a steps array.");
  }
  rejectUnknownKeys(
    scenario,
    [
      "steps",
      "sessionEntryPoint",
      "rejectMcp",
      "modernDiscovery",
      "registrationDelayMs",
    ],
    "Scenario",
  );
  if (
    scenario.sessionEntryPoint !== undefined &&
    scenario.sessionEntryPoint !== "load" &&
    scenario.sessionEntryPoint !== "resume"
  )
    throw new Error("sessionEntryPoint must be load or resume.");
  if (
    scenario.rejectMcp !== undefined &&
    typeof scenario.rejectMcp !== "boolean"
  )
    throw new Error("rejectMcp must be a boolean.");
  if (
    scenario.modernDiscovery !== undefined &&
    typeof scenario.modernDiscovery !== "boolean"
  )
    throw new Error("modernDiscovery must be a boolean.");
  readDelay(scenario.registrationDelayMs ?? 0, "Scenario registration");
  if (!Array.isArray(scenario.steps)) {
    throw new Error("A scenario must contain a steps array.");
  }
  return Array.from(scenario.steps, readStep);
}

type Step = ReturnType<typeof readStep>;
type TestSession = {
  modernSessionId?: string;
  next: number;
  serverId?: string;
  active?: AbortController;
  step?: Step;
};

function nextStep(steps: readonly Step[], session: TestSession, text: string) {
  const step = steps[session.next];
  if (!step) {
    throw RequestError.invalidParams(
      undefined,
      "The scenario has no more steps.",
    );
  }
  if (
    step.promptPrefix ? !text.startsWith(step.prompt) : step.prompt !== text
  ) {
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

async function playTools(
  client: AgentContext,
  session: TestSession,
  step: Step | undefined,
  signal: AbortSignal,
) {
  for (const call of step?.toolCalls ?? []) {
    if (!session.serverId)
      throw new Error("The scenario requires the Taube MCP server.");
    const response = await client.request<MessageMcpResponse, unknown>(
      "mcp/message",
      {
        serverId: session.serverId,
        requestId: randomUUID(),
        method: "tools/call",
        sessionId: session.modernSessionId,
        params: {
          name: call.name,
          arguments: call.arguments ?? {},
          ...(session.modernSessionId && { _meta: modernMeta }),
        },
      },
      {
        cancellationSignal: AbortSignal.any([
          signal,
          AbortSignal.timeout(5000),
        ]),
      },
    );
    const result = "result" in response ? response.result : response.error;
    if (
      Boolean(isRecord(result) && result.isError) !== !!call.isError ||
      (call.contains !== undefined &&
        !JSON.stringify(result).includes(call.contains))
    )
      throw new Error(
        `Unexpected result from ${call.name}: ${JSON.stringify(result)}.`,
      );
  }
}

async function openToolBinding(
  client: AgentContext,
  servers: McpServer[],
  scenario?: TestScenario,
  usesTools?: boolean,
) {
  if (servers.length && scenario?.registrationDelayMs)
    await setTimeout(scenario.registrationDelayMs);
  if (scenario?.modernDiscovery) return probeModernDiscovery(client, servers);
  if (usesTools) return registerTools(client, servers);
}

async function registerTools(client: AgentContext, servers: McpServer[]) {
  const descriptor = servers.find(
    (item) => item.name === "taube-caller" && "serverId" in item,
  );
  if (
    !descriptor ||
    !("serverId" in descriptor) ||
    typeof descriptor.serverId !== "string"
  )
    return;
  await client.request("mcp/message", {
    serverId: descriptor.serverId,
    requestId: randomUUID(),
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-acp", version: manifest.version },
    },
  });
  await client.request("mcp/message", {
    serverId: descriptor.serverId,
    requestId: randomUUID(),
    method: "tools/list",
  });
  return descriptor.serverId;
}

async function playStep(
  client: AgentContext,
  sessionId: string,
  step: Step | undefined,
  text: string,
  turnSignal: AbortSignal,
) {
  if (step?.git) await playGit(step.git);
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

function restoreSession(
  sessions: Map<string, TestSession>,
  scenario: TestScenario | undefined,
  method: "load" | "resume",
) {
  return async (
    client: AgentContext,
    params: { sessionId: string; mcpServers?: McpServer[] },
  ) => {
    if (scenario?.sessionEntryPoint !== method)
      throw new RequestError(-32601, "Unscripted session entry point.");
    sessions.set(params.sessionId, {
      next: 0,
      serverId: await openToolBinding(
        client,
        params.mcpServers ?? [],
        scenario,
        true,
      ),
      modernSessionId: scenario.modernDiscovery ? params.sessionId : undefined,
    });
    return {};
  };
}

/** Create a local ACP agent for one connection. Call connect() to start it. */
export function createTestAgent(scenario?: TestScenario): AgentApp {
  const steps = scenario === undefined ? undefined : readSteps(scenario);
  const sessions = new Map<string, TestSession>();
  const usesTools =
    scenario?.modernDiscovery || steps?.some((step) => step.toolCalls.length);
  const entryPoint = scenario?.sessionEntryPoint;
  const load = restoreSession(sessions, scenario, "load");
  const resume = restoreSession(sessions, scenario, "resume");
  return agent({ name: "test-acp" })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: usesTools ? "taube-test-acp-caller-tools" : "test-acp",
        version: manifest.version,
      },
      ...(usesTools && {
        agentCapabilities: {
          mcpCapabilities: { acp: true },
          loadSession: entryPoint === "load",
          ...(entryPoint === "resume" && {
            sessionCapabilities: { resume: {} },
          }),
          promptCapabilities: { image: true, embeddedContext: true },
        },
      }),
    }))
    .onRequest("session/load", ({ client, params }) => load(client, params))
    .onRequest("session/resume", ({ client, params }) => resume(client, params))
    .onRequest("session/new", async ({ client, params }) => {
      if (scenario?.rejectMcp && params.mcpServers.length)
        throw RequestError.invalidParams();
      const sessionId = randomUUID();
      const serverId = await openToolBinding(
        client,
        params.mcpServers,
        scenario,
        usesTools,
      );
      sessions.set(sessionId, {
        next: 0,
        serverId,
        modernSessionId: scenario?.modernDiscovery ? sessionId : undefined,
      });
      if (usesTools)
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "compact", description: "Compact the conversation" },
            ],
          },
        });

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
          await playTools(client, session, step, turnSignal);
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
