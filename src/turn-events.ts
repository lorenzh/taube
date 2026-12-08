import { randomUUID } from "node:crypto";
import type {
  PermissionOption,
  RequestPermissionRequest,
  ToolCallStatus,
  ToolKind,
} from "@agentclientprotocol/sdk";
import { journalSubject } from "./caller-permissions.ts";
import type { PermissionTools } from "./permission.ts";
import { validToolCallId } from "./tool-limits.ts";

export type TextEvent = { type: "text"; at: string; text: string };
export type ToolEvent = {
  type: "tool";
  toolCallId: string;
  toolName?: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  startedAt: string;
  finishedAt: string | null;
};
type Change = { from: string | null; to: string | null };
export type SelectionEvent = {
  type: "selection";
  at: string;
  model?: Change;
  effort?: Change;
};
export type PermissionEvent = {
  type: "permission";
  requestId: string;
  toolCallId?: string;
  at: string;
  expiresAt: string | null;
  decidedAt: string | null;
  toolKind: ToolKind;
  toolName?: string;
  description: string;
  options: Pick<PermissionOption, "optionId" | "kind">[];
  outcome: "pending" | "selected" | "denied" | "expired" | "cancelled";
  optionId: string | null;
  optionKind: PermissionOption["kind"] | null;
  decidedBy:
    | "caller"
    | "deny"
    | "expiry"
    | "allowance"
    | "adapter"
    | "runner"
    | "interrupt"
    | null;
  allowance?: string;
};
export type TurnEvent =
  | ToolEvent
  | TextEvent
  | SelectionEvent
  | PermissionEvent;
export type Observation =
  | Exclude<TurnEvent, ToolEvent | TextEvent>
  | (TextEvent & { messageKey?: string })
  | {
      type: "tool";
      at: string;
      toolCallId: string;
      kind: ToolKind;
      title: string;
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
