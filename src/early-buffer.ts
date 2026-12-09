import type { ToolEvent } from "./contract.ts";
import { toolChange, toolRetitle } from "./tool-scope.ts";
import type { Observation } from "./turn-events.ts";

type Entry = { sessionId: string; event: Observation };
type Item = Entry | { omitted: number };
type Call = Pick<ToolEvent, "status" | "title" | "kind">;

// Only tools from the established session reach this buffer. Permissions can
// arrive before session/new completes and still need their session filter.
export class EarlyBuffer {
  private items: Item[] = [];
  private calls = new Map<string, Call>();
  private omittedIds = new Set<string>();
  // Title-only refinements at the end of the buffer, by call. A refinement
  // replaces its call's entry here, so it never moves across another event.
  private refinements = new Map<string, Entry>();

  get length() {
    return this.items.length;
  }

  // The kind of an admitted call, for refinements that omit it.
  toolKind(toolCallId: string) {
    return this.calls.get(toolCallId)?.kind;
  }

  private append(item: Item) {
    this.refinements.clear();
    this.items.push(item);
  }

  push(sessionId: string, event: Observation) {
    if (event.type !== "tool") {
      this.append({ sessionId, event });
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
      else this.append({ omitted: 1 });
      return;
    }
    if (status === undefined) {
      // Only admitted calls have a title. Consecutive refinements share one
      // entry per call, so they cannot grow the buffer.
      if (title === undefined || !call) return;
      call.title = title;
      const entry = this.refinements.get(event.toolCallId);
      if (entry) entry.event = event;
      else {
        const added = { sessionId, event };
        this.items.push(added);
        this.refinements.set(event.toolCallId, added);
      }
      return;
    }
    this.calls.set(event.toolCallId, {
      status,
      title: title ?? call?.title ?? event.title,
      kind: call?.kind ?? event.kind,
    });
    this.append({ sessionId, event });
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
    this.refinements.clear();
  }
}
