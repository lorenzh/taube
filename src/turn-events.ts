import { randomUUID } from "node:crypto";
import type {
  RequestPermissionRequest,
  ToolCallStatus,
  ToolKind,
} from "@agentclientprotocol/sdk";
import { journalSubject } from "./caller-permissions.ts";
import type {
  PermissionEvent,
  TextEvent,
  ToolEvent,
  TurnEvent,
} from "./contract.ts";
import type { PermissionTools } from "./permission.ts";
import { validToolCallId } from "./tool-limits.ts";

export type Observation =
  | Exclude<TurnEvent, ToolEvent | TextEvent>
  | (TextEvent & { messageKey?: string })
  | {
      type: "tool";
      at: string;
      toolCallId: string;
      kind: ToolKind;
      title: string;
      // True when `title` names the call's command or path, not the fallback
      // tool name. Streaming adapters send the input after the first event.
      titled?: boolean;
      toolName?: string;
      status?: ToolCallStatus | null;
      initial: boolean;
    };

export function permissionRequest(
  params: RequestPermissionRequest,
  summary: ReturnType<PermissionTools["denied"]>,
): PermissionEvent {
  const toolKind = summary.toolKind ?? "other";
  const fallback = summary.toolName ?? summary.toolTitle ?? toolKind;
  return {
    type: "permission",
    requestId: randomUUID(),
    ...(validToolCallId(params.toolCall?.toolCallId) && {
      toolCallId: params.toolCall.toolCallId,
    }),
    at: new Date().toISOString(),
    expiresAt: null,
    decidedAt: null,
    toolKind,
    toolName: summary.toolName,
    description: params.toolCall
      ? journalSubject(params.toolCall, toolKind, fallback).description
      : fallback,
    options: Array.isArray(params.options)
      ? params.options
          .filter(
            (o) =>
              typeof o?.optionId === "string" && typeof o.kind === "string",
          )
          .map(({ optionId, kind }) => ({ optionId, kind }))
      : [],
    optionId: null,
    optionKind: null,
    outcome: "pending",
    decidedBy: null,
  };
}

export function permissionDecision(
  request: PermissionEvent,
  decidedBy:
    | "caller"
    | "adapter"
    | "expiry"
    | "runner"
    | "deny"
    | "allowance"
    | "interrupt",
  optionId?: string,
): PermissionEvent & { decidedAt: string } {
  const outcomes = {
    allowance: "cancelled",
    deny: "denied",
    expiry: "expired",
    adapter: "cancelled",
    runner: "cancelled",
    caller: "cancelled",
    interrupt: "cancelled",
  } as const;
  return {
    ...request,
    decidedAt: new Date().toISOString(),
    decidedBy,
    outcome: optionId === undefined ? outcomes[decidedBy] : "selected",
    optionId: optionId ?? null,
    optionKind:
      request.options.find((option) => option.optionId === optionId)?.kind ??
      null,
  };
}
