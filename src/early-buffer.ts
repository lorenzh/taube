import type { ToolEvent } from "./contract.ts";
import { toolChange, toolRetitle } from "./tool-scope.ts";
import type { Observation } from "./turn-events.ts";

type Entry = { sessionId: string; event: Observation; inTurn: boolean };
type Item = Entry | { omitted: number };
// `kind` is the latest kind the call reported, not its first.
type Call = Pick<ToolEvent, "status" | "title" | "kind">;

// Only tools from the established session reach this buffer. Permissions can
// arrive before session/new completes and still need their session filter.
export class EarlyBuffer {
  private items: Item[] = [];
  private calls = new Map<string, Call>();
  private omittedIds = new Set<string>();
  // Title-only refinements after the last other item, one per call in order
  // of each call's latest refinement. A refinement never passes another item.
  private refinements = new Map<string, Entry>();

  get length() {
    return this.items.length + this.refinements.size;
  }

  // The latest kind of an admitted call, for refinements that omit it.
  toolKind(toolCallId: string) {
    return this.calls.get(toolCallId)?.kind;
  }

  private commit() {
    for (const entry of this.refinements.values()) this.items.push(entry);
    this.refinements.clear();
  }

  private append(item: Item) {
    this.commit();
    this.items.push(item);
  }

  push(sessionId: string, event: Observation, inTurn = false) {
    if (event.type !== "tool") {
      this.append({ sessionId, event, inTurn });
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
      this.commit();
      const last = this.items.at(-1);
      if (last && "omitted" in last) last.omitted++;
      else this.items.push({ omitted: 1 });
      return;
    }
    if (status === undefined) {
      // Only admitted calls have a record.
      if (!call) return;
      call.kind = event.kind;
      if (title === undefined) return;
      call.title = title;
      // Move the call's refinement to the end of the run.
      this.refinements.delete(event.toolCallId);
      this.refinements.set(event.toolCallId, { sessionId, event, inTurn });
      return;
    }
    this.calls.set(event.toolCallId, {
      status,
      title: title ?? call?.title ?? event.title,
      kind: event.kind,
    });
    this.append({ sessionId, event, inTurn });
  }

  flush(
    sessionId: string | undefined,
    write: (event: Observation, inTurn: boolean) => void,
    omit: (count: number) => void,
    remember: (id: string) => void,
    rememberKind?: (id: string, kind: ToolEvent["kind"]) => void,
  ) {
    this.commit();
    for (const item of this.items) {
      if ("omitted" in item) omit(item.omitted);
      else if (item.sessionId === sessionId) write(item.event, item.inTurn);
    }
    for (const id of this.omittedIds) remember(id);
    // A replayed event carries the kind it was observed with. A kind change
    // without a title or status change has no event, so pass it on here.
    if (rememberKind)
      for (const [id, call] of this.calls) rememberKind(id, call.kind);
    this.items.length = 0;
    this.calls.clear();
    this.omittedIds.clear();
  }
}
