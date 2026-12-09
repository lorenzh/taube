import type { ToolEvent } from "./contract.ts";
import { toolChange, toolRetitle } from "./tool-scope.ts";
import type { Observation } from "./turn-events.ts";

type Entry = { sessionId: string; event: Observation };
type Item = Entry | { omitted: number };
// `retitle` is the call's title-only refinement since its last status change.
type Call = { status: ToolEvent["status"]; title: string; retitle?: Entry };

// Only tools from the established session reach this buffer. Permissions can
// arrive before session/new completes and still need their session filter.
export class EarlyBuffer {
  private items: Item[] = [];
  private calls = new Map<string, Call>();
  private omittedIds = new Set<string>();

  get length() {
    return this.items.length;
  }

  push(sessionId: string, event: Observation) {
    if (event.type !== "tool") {
      this.items.push({ sessionId, event });
      return;
    }
    const call = this.calls.get(event.toolCallId);
    const status = toolChange(
      event,
      call?.status,
      this.calls.size,
      this.omittedIds,
    );
    const title = toolRetitle(event, call?.title);
    if (status === "omitted") {
      const last = this.items.at(-1);
      if (last && "omitted" in last) last.omitted++;
      else this.items.push({ omitted: 1 });
      return;
    }
    if (status === undefined) {
      // Only admitted calls have a title. Refinements between two status
      // changes share one item, so they cannot grow the buffer.
      if (title === undefined || !call) return;
      call.title = title;
      if (call.retitle) call.retitle.event = event;
      else {
        call.retitle = { sessionId, event };
        this.items.push(call.retitle);
      }
      return;
    }
    this.calls.set(event.toolCallId, {
      status,
      title: title ?? call?.title ?? event.title,
    });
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
