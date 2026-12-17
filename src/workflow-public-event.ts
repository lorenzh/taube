import type {
  WorkflowCheckout,
  WorkflowEventData,
  WorkflowNode,
  WorkflowNodeStatus,
  WorkflowPublicEvent,
  WorkflowStatus,
  WorkflowValueDescriptor,
} from "./contract.ts";
import { type Fields, fields } from "./workflow-format.ts";
import type { WorkflowEvent } from "./workflow-journal.ts";

export const number = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;
const text = (v: unknown) => (typeof v === "string" ? v : null);
export function status(v: unknown): WorkflowStatus {
  return v === "completed" || v === "running" || v === "interrupted"
    ? v
    : "failed";
}
export function nodeStatus(v: unknown): WorkflowNodeStatus {
  return v === "skipped" || v === "pending" ? v : status(v);
}
export function totals(d: Fields) {
  return {
    dispatches: number(d.dispatches),
    retries: number(d.retries),
    schemaRetries: number(d.schemaRetries),
    ms: number(d.ms),
  };
}
export function describe(v: unknown): WorkflowValueDescriptor | null {
  if (v === undefined) return null;
  const type = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  const bytes = Buffer.byteLength(JSON.stringify(v));
  if (Array.isArray(v)) return { type, bytes, count: v.length };
  return { type, bytes };
}
const codes = new Set(
  "prompt_empty target_unknown target_not_installed caller_required caller_ambiguous caller_conflict caller_invalid auth_required model_unavailable effort_unavailable adapter_launch_failed adapter_exited transport_closed stop_reason load_unsupported queue_timeout owner_lost interrupt_timeout permission_required permission_rejected mode_unavailable mode_unconfirmed correlated_reply_missing correlated_delivery_unresolved".split(
    " ",
  ),
);
export function failure(v: unknown) {
  const code = text(fields(v).code);
  return code && codes.has(code) ? code : null;
}
export function limitName(v: unknown) {
  const names = [
    "maxDispatches",
    "maxSpread",
    "maxItems",
    "maxRounds",
    "maxExecutions",
    "dynamicDepth",
    "runTimeout",
    "journalBytes",
    "spreadBytes",
    "valueBytes",
    "promptBytes",
  ];
  return typeof v === "string" && names.includes(v) ? v : null;
}
type Context = {
  inputs: Fields;
  nodes: WorkflowNode[];
  worktree: WorkflowCheckout | null;
};
function payload<K extends keyof WorkflowEventData>(
  type: K,
  data: WorkflowEventData[K],
) {
  return { type, data };
}
function dispatchResult(d: Fields) {
  return {
    harness: text(d.harness),
    requestId: text(d.requestId),
    sessionId: text(d.sessionId),
    acpSessionId: text(d.acpSessionId),
    status: ["completed", "interrupted", "failed"].includes(String(d.status))
      ? String(d.status)
      : "unknown",
    promptDelivered:
      typeof d.promptDelivered === "boolean" ? d.promptDelivered : null,
    failure: failure(d.failure),
    ms: number(d.ms),
    reply: describe(d.reply),
  };
}
// A step that renders its message only after dispatch records the size as null.
function promptSize(d: Fields) {
  if (typeof d.prompt === "string") return Buffer.byteLength(d.prompt);
  return typeof d.promptBytes === "number" ? d.promptBytes : null;
}
function body({ type, data: d }: WorkflowEvent, c: Context) {
  switch (type) {
    case "run_started":
      return payload(type, {
        inputs: Object.entries(c.inputs).map(([name, value]) => ({
          name,
          type: describe(value)?.type ?? "null",
        })),
      });
    case "run_continued":
    case "step_started":
      return payload(type, {});
    case "step_finished":
      return payload(type, {
        status: nodeStatus(d.status),
        ms: number(d.ms),
        result: describe(d.value),
      });
    case "dispatch_started":
      return payload(type, {
        requestId: text(d.requestId),
        target: text(d.target),
        readOnly: d.readOnly === true,
        promptBytes: promptSize(d),
        schema:
          d.schemaType === "object" || d.schemaType === "array"
            ? { type: d.schemaType }
            : null,
      });
    case "dispatch_finished":
      return payload(type, dispatchResult(d));
    case "follow_up":
      return payload(type, {
        requestId: text(d.requestId),
        sessionId: text(d.sessionId),
        acpSessionId: text(d.acpSessionId),
      });
    case "retry":
      return payload(type, {
        requestId: text(d.requestId),
        retry: number(d.retry),
      });
    case "schema_retry":
      return payload(type, {
        requestId: text(d.requestId),
        correction: number(d.correction),
      });
    case "question_pending":
      return payload(type, {
        questionId: text(d.questionId),
        sessionId: text(d.sessionId),
      });
    case "permission_pending":
      return payload(type, { requestId: text(d.requestId) });
    case "round_started":
      return payload(type, { round: number(d.round), max: number(d.max) });
    case "round_finished":
      return payload(type, { round: number(d.round), until: d.until === true });
    case "state_changed":
      return payload(type, {
        round: number(d.round),
        state: describe(Object.hasOwn(d, "state") ? d.state : d.last),
      });
    case "structure_checked":
      return payload(type, { nodes: structuredClone(c.nodes) });
    case "spread_started":
      return payload(type, { total: number(d.total) });
    case "spread_element_started":
      return payload(type, { index: number(d.index), item: describe(d.item) });
    case "spread_element_finished":
      return payload(type, { index: number(d.index), done: number(d.done) });
    case "spread_joined":
      return payload(type, {
        ok: Array.isArray(d.ok) ? d.ok.length : 0,
        errors: Array.isArray(d.errors) ? d.errors.length : 0,
      });
    case "limit_reached":
      return payload(type, { limit: limitName(d.limit) });
    case "run_output":
      return payload(type, { result: describe(d.output) });
    case "run_finished":
      return payload(type, {
        status: status(d.status),
        totals: totals(fields(d.totals)),
      });
    case "worktree_bound":
    case "run_worktree":
      return payload(type, { worktree: c.worktree });
  }
}
export function publicEvent(e: WorkflowEvent, c: Context): WorkflowPublicEvent {
  const result = body(e, c) ?? payload("opaque", { sourceType: e.type });
  const { v, runId, epoch, seq, at, path } = e;
  return { v, runId, epoch, seq, at, path, ...result };
}
