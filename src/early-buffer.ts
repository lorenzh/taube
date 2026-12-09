import type { ToolEvent } from "./contract.ts";
import { toolChange } from "./tool-scope.ts";
import type { Observation } from "./turn-events.ts";

type Item = { sessionId: string; event: Observation } | { omitted: number };

// Only tools from the established session reach this buffer. Permissions can
// arrive before session/new completes and still need their session filter.
export class EarlyBuffer {
  private items: Item[] = [];
  private calls = new Map<string, ToolEvent["status"]>();
  private omittedIds = new Set<string>();

  get length() {
    return this.items.length;
  }

  push(sessionId: string, event: Observation) {
    if (event.type === "tool") {
      const status = toolChange(
        event,
        this.calls.get(event.toolCallId),
        this.calls.size,
        this.omittedIds,
      );
      if (status === undefined) return;
      if (status === "omitted") {
        const last = this.items.at(-1);
        if (last && "omitted" in last) last.omitted++;
        else this.items.push({ omitted: 1 });
        return;
      }
      this.calls.set(event.toolCallId, status);
    }
    this.items.push({ sessionId, event });
  }

  flush(
    sessionId: string | undefined,
    write: (event: Observation) => void,
    omit: (count: number) => void,
    remember: (id: string) => void,
  ) {
    for (const item of this.items) {
      if ("omitted" in item) omit(item.omitted);
      else if (item.sessionId === sessionId) write(item.event);
    }
    for (const id of this.omittedIds) remember(id);
    this.items.length = 0;
    this.calls.clear();
    this.omittedIds.clear();
  }
}
