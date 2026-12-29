// Exposes the caller tools over MCP carried by the adapter's ACP connection.

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ContentBlock,
  McpServer,
  MessageMcpRequest,
  MessageMcpResponse,
} from "@agentclientprotocol/sdk";
import type { CallerTool, CallerToolAvailability } from "../contract.ts";
import { DispatchError } from "../dispatch-error.ts";
import { QuestionCapacityBusy } from "../sessions/question-pool.ts";
import { errorMessage } from "../shared/errors.ts";
import { isRecord } from "../shared/record.ts";
import { callerTools } from "./caller-profile.ts";

import {
  discoveryResult,
  statelessClaim,
  statelessEnvelope,
  statelessResult,
} from "./stateless-mcp.ts";

const string = { type: "string" };
const boolean = { type: "boolean" };
const integer = { type: "integer" };
const tools = {
  ask_caller: {
    description:
      "The reader does not see your conversation. Ask only when a decision changes the outcome and the brief does not answer it. Otherwise decide and state the assumption in your output. If the result is pending, continue when canContinue is true or end your turn and wait for the answer. Use attachments only on profiles that support them.",
    inputSchema: {
      type: "object",
      required: ["context", "finding", "question", "kind", "recommendation"],
      properties: {
        context: string,
        finding: string,
        question: string,
        kind: { enum: ["text", "single", "multi"] },
        options: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "label", "consequence"],
            properties: { id: string, label: string, consequence: string },
          },
        },
        recommendation: {
          type: "object",
          required: ["why"],
          properties: {
            id: string,
            ids: { type: "array", items: string },
            text: string,
            why: string,
          },
        },
        allowOther: boolean,
        canContinue: boolean,
        attachments: { type: "array", items: string },
      },
    },
  },
  progress: {
    description:
      "Report your current phase, step, total and optional note to the caller.",
    inputSchema: {
      type: "object",
      required: ["phase"],
      properties: {
        phase: string,
        step: integer,
        total: integer,
        note: string,
      },
    },
  },
  brief: {
    description:
      "Reread the original brief and the questions and answers for this session.",
    inputSchema: { type: "object", properties: {} },
  },
} satisfies Record<CallerTool, object>;

type CarrierRequest = MessageMcpRequest & {
  sessionId?: string;
  toolCallId?: string;
};

export function readMcpRequest(value: unknown): CarrierRequest {
  if (
    !isRecord(value) ||
    typeof value.serverId !== "string" ||
    typeof value.requestId !== "string" ||
    typeof value.method !== "string" ||
    (value.params != null && !isRecord(value.params)) ||
    (value.sessionId != null && typeof value.sessionId !== "string") ||
    (value.toolCallId != null &&
      (typeof value.toolCallId !== "string" || !value.sessionId))
  )
    throw new Error("Invalid ACP MCP request.");
  return {
    serverId: value.serverId,
    requestId: value.requestId,
    method: value.method,
    params: value.params,
    sessionId: value.sessionId ?? undefined,
    toolCallId: value.toolCallId ?? undefined,
  };
}

export function toolResult(value: unknown, attachments: ContentBlock[] = []) {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }, ...attachments],
  };
}

type ToolOptions = {
  ask: boolean | (() => boolean);
  askUnavailableReason?: string;
  onRegistered: (availability: CallerToolAvailability) => Promise<void>;
  sessionId?: () => string | undefined;
  call: (name: CallerTool, args: unknown) => unknown | Promise<unknown>;
};

async function callTool(
  params: MessageMcpRequest["params"],
  availability: CallerToolAvailability,
  call: ToolOptions["call"],
): Promise<MessageMcpResponse> {
  if (typeof params?.name !== "string")
    return { error: { code: -32602, message: "Missing MCP tool name." } };
  const name = params.name as CallerTool;
  if (!Object.hasOwn(tools, name) || availability[name].state !== "available")
    return {
      error: { code: -32602, message: "Caller tool is unavailable." },
    };
  try {
    return { result: await call(name, params?.arguments) };
  } catch (error) {
    return {
      result: {
        ...toolResult(
          error instanceof QuestionCapacityBusy
            ? {
                status: "busy",
                code: "busy",
                retryable: true,
                error: error.message,
              }
            : { error: errorMessage(error) },
        ),
        isError: true,
      },
    };
  }
}

function requireTools(
  names: readonly CallerTool[],
  current: CallerToolAvailability,
) {
  const missing = Object.fromEntries(
    names.flatMap((name) =>
      current[name].state === "available"
        ? []
        : [[name, current[name].reason ?? "registration_failed"]],
    ),
  );
  if (Object.keys(missing).length)
    throw new DispatchError(
      `Required caller tools unavailable: ${Object.entries(missing)
        .map(([name, reason]) => `${name} (${reason})`)
        .join(", ")}.`,
      { code: "required_tool_unavailable", tools: missing },
    );
}

function legacyHandshake(
  method: string,
  params: CarrierRequest["params"],
  name: string,
): MessageMcpResponse {
  if (method === "ping") return { result: {} };
  const protocolVersion = params?.protocolVersion ?? "2025-03-26";
  if (protocolVersion !== "2025-03-26")
    return {
      error: { code: -32602, message: "Unsupported legacy MCP revision." },
    };
  return {
    result: {
      protocolVersion,
      serverInfo: { name, version: "1" },
      capabilities: { tools: {} },
    },
  };
}

function scoped(
  request: CarrierRequest,
  active: string | undefined,
  modern: boolean,
) {
  if (request.sessionId !== undefined) return request.sessionId === active;
  return !modern || request.method !== "tools/call";
}

function listingResponse(
  { method, params }: CarrierRequest,
  {
    modern,
    allowed,
    name,
  }: { modern: boolean; allowed: ReadonlySet<CallerTool>; name: string },
): MessageMcpResponse {
  if (method === "server/discover" && modern)
    return { result: discoveryResult() };
  if ((method === "initialize" || method === "ping") && !modern)
    return legacyHandshake(method, params, name);
  if (method === "tools/list")
    return {
      result: {
        tools: Object.entries(tools)
          .filter(([name]) => allowed.has(name as CallerTool))
          .map(([name, spec]) => ({ name, ...spec })),
      },
    };
  return { error: { code: -32601, message: "Unknown MCP method." } };
}

function admit(
  request: CarrierRequest,
  active: string | undefined,
  {
    modern,
    awaitingDiscovery,
  }: { modern: boolean; awaitingDiscovery: boolean },
  signal?: AbortSignal,
): MessageMcpResponse | undefined {
  if (!scoped(request, active, modern))
    return {
      error: {
        code: -32602,
        message: "MCP request needs the active ACP session.",
      },
    };
  if (signal?.aborted)
    return { error: { code: -32800, message: "MCP request cancelled." } };
  if (modern) {
    const error = statelessEnvelope(request.params);
    if (error) return error;
  }
  if (awaitingDiscovery && request.method === "tools/list")
    return { error: { code: -32602, message: "MCP discovery is required." } };
}

type ToolStatus = {
  advertised: boolean;
  verified: boolean;
  unavailable: string;
  ask: boolean;
  selectedAsk: boolean;
  briefReason?: string;
  askUnavailableReason?: string;
};

// Why one excluded tool is unavailable. Disabled admission reports its own
// reason even on a route that never selected `ask_caller`; a qualified route
// without an answer channel reports the missing route.
function excludedReason(tool: CallerTool, status: ToolStatus) {
  if (tool === "ask_caller" && !status.ask)
    return (
      status.askUnavailableReason ??
      (status.selectedAsk ? "no_answer_route" : status.unavailable)
    );
  if (tool === "brief") return status.briefReason ?? status.unavailable;
  return status.unavailable;
}

function toolAvailability(
  allowed: ReadonlySet<CallerTool>,
  status: ToolStatus,
): CallerToolAvailability {
  const { advertised, verified, unavailable } = status;
  const unverified = advertised ? "pending" : "unavailable";
  const state = verified ? "available" : unverified;
  return Object.fromEntries(
    callerTools.map((tool) => [
      tool,
      allowed.has(tool)
        ? { state, reason: advertised ? null : unavailable }
        : { state: "unavailable", reason: excludedReason(tool, status) },
    ]),
  ) as CallerToolAvailability;
}

function callerServerDescriptor() {
  return {
    name: "taube-caller",
    type: "acp",
    serverId: randomUUID(),
  } satisfies McpServer;
}

export function callerMcp({
  ask,
  askUnavailableReason,
  onRegistered,
  call,
  sessionId,
}: ToolOptions) {
  const descriptor = callerServerDescriptor();
  const ready = Promise.withResolvers<void>();
  let advertised = false;
  let stateless = false;
  let requireDiscovery = false;
  let discovered = false;
  let verified = false;
  let unavailable = "unverified_profile";
  let briefReason: string | undefined;
  let allowed = new Set<CallerTool>();
  let selectedAsk = false;
  const canAsk = () => (typeof ask === "function" ? ask() : ask);
  const availability = () =>
    toolAvailability(allowed, {
      advertised,
      verified,
      unavailable,
      ask: canAsk(),
      selectedAsk,
      briefReason,
      askUnavailableReason,
    });
  async function handle(
    request: CarrierRequest,
    signal?: AbortSignal,
  ): Promise<MessageMcpResponse> {
    const { serverId, method, params } = request;
    if (!advertised || serverId !== descriptor.serverId)
      return { error: { code: -32602, message: "Unknown MCP server." } };
    const modern =
      requireDiscovery || stateless || statelessClaim(method, params);
    const error = admit(
      request,
      sessionId?.(),
      { modern, awaitingDiscovery: requireDiscovery && !discovered },
      signal,
    );
    if (error) return error;
    stateless = modern;
    discovered ||= method === "server/discover";
    if (method === "tools/list") {
      verified = true;
      ready.resolve();
    }
    const response =
      method === "tools/call"
        ? await callTool(params, availability(), call)
        : listingResponse(request, { modern, allowed, name: descriptor.name });
    return modern
      ? statelessResult(method, response, descriptor.name)
      : response;
  }
  return {
    advertise(
      selected: readonly CallerTool[] = callerTools,
      native = false,
      excludedBriefReason?: string,
    ) {
      briefReason = excludedBriefReason;
      selectedAsk = selected.includes("ask_caller");
      requireDiscovery = native;
      allowed = new Set(
        selected.filter((tool) => tool !== "ask_caller" || canAsk()),
      );
      advertised = allowed.size > 0;
      return advertised ? [descriptor] : [];
    },
    availability,
    async finishRegistration(signal: AbortSignal) {
      if (advertised && !verified) {
        await Promise.race([
          ready.promise,
          delay(10_000, undefined, { signal, ref: false }),
        ]);
        advertised = verified;
        if (!verified) unavailable = "registration_failed";
      }
      await onRegistered(availability());
    },
    unsupported(reason: string) {
      advertised = false;
      verified = false;
      unavailable = reason;
      return [];
    },
    handle,
    require: (names: readonly CallerTool[]) =>
      requireTools(names, availability()),
  };
}
