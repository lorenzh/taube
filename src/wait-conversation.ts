import type { SessionRecord } from "./contract.ts";
import { canonical } from "./registry-overlay.ts";
import { isActive } from "./sessions.ts";

function priority(session: SessionRecord) {
  if (session.acpSessionId !== null) return 1;
  return isActive(session.status) ? 0 : 2;
}

export function conversationSnapshot(
  sessions: SessionRecord[],
  aliases: ReadonlyMap<string, string>,
) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const children = new Map<string, SessionRecord[]>();
  for (const session of sessions) {
    const parent = session.resumedFromSessionId;
    if (!parent) continue;
    const siblings = children.get(parent);
    if (siblings) siblings.push(session);
    else children.set(parent, [session]);
  }
  const target = (s: SessionRecord) =>
    s.targetId ?? canonical(s.target, aliases);
  const linked = (parent: SessionRecord, child: SessionRecord) =>
    target(parent) === target(child) &&
    (child.acpSessionId === null || child.acpSessionId === parent.acpSessionId);

  // Each walk fails when it meets a run twice instead of looping forever.
  function cycleGuard() {
    const seen = new Set<string>();
    return (id: string) => {
      if (seen.has(id))
        throw new Error("Cannot identify the latest run of this conversation.");
      seen.add(id);
    };
  }

  // Walk back to the oldest linked run, or to the first run whose parent is missing.
  function earliest(source: SessionRecord) {
    const visit = cycleGuard();
    let current = source;
    while (current.resumedFromSessionId) {
      visit(current.id);
      const parent = byId.get(current.resumedFromSessionId);
      if (!parent) return { current, missing: current.resumedFromSessionId };
      if (!linked(parent, current)) break;
      current = parent;
    }
    return { current, missing: undefined };
  }

  function successor(current: SessionRecord, missing: string | undefined) {
    const siblings = children.get(missing ?? current.id) ?? [];
    if (missing && siblings.some((child) => target(child) !== target(current)))
      throw new Error("The conversation history is incomplete. Use --exact.");
    const candidates = missing
      ? siblings.slice()
      : siblings.filter((child) => linked(current, child));
    return candidates.sort(
      (a, b) =>
        priority(a) - priority(b) ||
        b.startedAt.localeCompare(a.startedAt) ||
        b.id.localeCompare(a.id),
    )[0];
  }

  function latest(
    source: SessionRecord,
    inScope: (s: SessionRecord) => boolean,
  ) {
    let { current, missing } = earliest(source);
    const visit = cycleGuard();
    while (true) {
      visit(missing ?? current.id);
      const next = successor(current, missing);
      if (!next) return current;
      if (!inScope(next))
        throw new Error(
          "A newer continuation exists outside the selected scope. Use a wider scope or --exact.",
        );
      current = next;
      missing = undefined;
    }
  }
  return { byId, latest };
}
