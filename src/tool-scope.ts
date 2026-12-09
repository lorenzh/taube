import type { ToolEvent } from "./contract.ts";
import { maxToolsPerScope, validToolCallId } from "./tool-limits.ts";
import type { Observation } from "./turn-events.ts";

export function rememberOmission(ids: Set<string>, id: string) {
  if (ids.size < maxToolsPerScope) ids.add(id);
}

// Return the status to retain, an omission marker, or nothing for a duplicate.
export function toolChange(
  event: Extract<Observation, { type: "tool" }>,
  previous: ToolEvent["status"] | undefined,
  admitted: number,
  omitted: Set<string>,
) {
  if (!validToolCallId(event.toolCallId))
    return event.initial ? "omitted" : undefined;
  if (previous === undefined) {
    if (!event.initial) return;
    if (admitted >= maxToolsPerScope) {
      if (omitted.has(event.toolCallId)) return;
      rememberOmission(omitted, event.toolCallId);
      return "omitted";
    }
  }
  const status = event.status ?? previous ?? "pending";
  if (status !== previous) return status;
}

// A streaming adapter sends the command or path after the first event.
export function toolRetitle(
  event: Extract<Observation, { type: "tool" }>,
  previous: string | undefined,
) {
  return previous !== undefined && event.titled && event.title !== previous
    ? event.title
    : undefined;
}

// A title-only refinement keeps the time the status last changed.
export function finishedAt(
  change: ToolEvent["status"] | undefined,
  previous: ToolEvent | undefined,
  at: string,
) {
  if (change === undefined) return previous?.finishedAt ?? null;
  return change === "completed" || change === "failed" ? at : null;
}
