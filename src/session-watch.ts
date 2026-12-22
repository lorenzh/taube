import { createReadStream, type FSWatcher, watch } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SessionEvent, SessionRecord } from "./contract.ts";
import { taubeHome } from "./home.ts";
import { uuidPattern } from "./session-channel.ts";
import { ActivityWindow } from "./sessions/activity.ts";
import { sameContextWindow } from "./sessions/context-window.ts";
import {
  isActive,
  isTerminal,
  listSessions,
  matchesStatus,
  publicSession,
  type SessionWithQuestions,
  sessionsDirectory,
} from "./sessions.ts";
import { readCallerEvents } from "./turn-history.ts";

type ChangeSample = {
  seq: number;
  status: SessionRecord["status"];
  changes: NonNullable<SessionRecord["worktree"]>["changes"];
};

async function* unseenSamples(
  session: SessionRecord,
  seen: number,
  offsets: Map<string, number>,
) {
  const tree = session.worktree;
  if (!tree || tree.changesSeq <= seen || !uuidPattern.test(session.id)) return;
  let offset = offsets.get(session.id) ?? 0;
  const file = createReadStream(
    join(taubeHome(), "worktree-changes", `${session.id}.ndjson`),
    { start: offset, encoding: "utf8" },
  );
  const lines = createInterface({ input: file, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const sample: ChangeSample = JSON.parse(line);
      offset += Buffer.byteLength(line) + 1;
      offsets.set(session.id, offset);
      if (sample.seq > seen) yield sample;
      if (sample.seq === tree.changesSeq) return;
    }
  } catch (error) {
    // Prune may have removed the samples since the record scan.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    lines.close();
    file.destroy();
  }
}

type WatchOptions = {
  dispatcher: string | null;
  exitOnFinish?: boolean;
  id?: string;
  once?: boolean;
  signal?: AbortSignal;
  snapshots?: boolean;
  persistOrphans?: boolean;
  status?: string;
};

type RoundOptions = Pick<WatchOptions, "id" | "once" | "signal" | "status"> & {
  activity: Map<string, ActivityWindow>;
  wake: () => void;
};

// A replacement snapshot lets monitors drop flights that were pruned.
function dropRemoved(
  baseline: Map<string, SessionRecord> | undefined,
  current: Map<string, SessionRecord>,
  offsets: Map<string, number>,
  activity: Map<string, ActivityWindow>,
) {
  if (!baseline) return false;
  const removed = Array.from(baseline.keys()).some((id) => !current.has(id));
  if (removed) {
    for (const id of offsets.keys()) if (!current.has(id)) offsets.delete(id);
    for (const [id, window] of activity) {
      window.cancel();
      if (!current.has(id)) activity.delete(id);
    }
  }
  return removed;
}

async function* sampledEvents(
  sessions: SessionRecord[],
  baseline: Map<string, SessionRecord>,
  offsets: Map<string, number>,
  sampled: Set<string>,
  status: string | undefined,
): AsyncGenerator<SessionEvent, void> {
  for (const session of sessions) {
    const tree = session.worktree;
    const seen = baseline.get(session.id)?.worktree?.changesSeq ?? 0;
    if (!tree) continue;
    for await (const sample of unseenSamples(session, seen, offsets)) {
      const event = {
        ...session,
        status: sample.status,
        worktree: {
          ...tree,
          changes: sample.changes,
          changesSeq: sample.seq,
          changesError: undefined,
        },
      };
      if (sample.status === session.status) sampled.add(session.id);
      if (matchesStatus(event, status))
        yield { type: "status", session: publicSession(event) };
    }
  }
}

function registeredTools(session: SessionRecord) {
  const tools = session.callerTools;
  return JSON.stringify([tools?.ask_caller, tools?.progress, tools?.brief]);
}

function sameDetails(before: SessionRecord, session: SessionRecord) {
  return (
    before.acpSessionId === session.acpSessionId &&
    before.permissionPending === session.permissionPending &&
    before.questionPending === session.questionPending &&
    JSON.stringify(before.progress) === JSON.stringify(session.progress) &&
    registeredTools(before) === registeredTools(session) &&
    before.questionId === session.questionId &&
    before.eventWatermark === session.eventWatermark &&
    sameContextWindow(before.contextWindow, session.contextWindow) &&
    before.selection?.confirmedAt === session.selection?.confirmedAt &&
    before.selection?.confirmed?.model ===
      session.selection?.confirmed?.model &&
    before.selection?.confirmed?.effort ===
      session.selection?.confirmed?.effort &&
    before.reportedModel === session.reportedModel &&
    before.origin?.hostname === session.origin?.hostname &&
    before.worktree?.dirtyAtStart === session.worktree?.dirtyAtStart &&
    before.setup?.status === session.setup?.status &&
    JSON.stringify(before.worktree?.delivery) ===
      JSON.stringify(session.worktree?.delivery) &&
    before.interrupted?.length === session.interrupted?.length
  );
}

function statusChange(
  session: SessionRecord,
  baseline: Map<string, SessionRecord> | undefined,
  { id, once, status }: RoundOptions,
) {
  if (!matchesStatus(session, status)) {
    if (once && id !== undefined && isTerminal(session.status))
      throw new Error(
        `Session ${id} is ${session.status} and cannot match --status ${status}.`,
      );
    return;
  }
  if (!baseline && (id === undefined || isActive(session.status))) return;
  const before = baseline?.get(session.id);
  if (before?.status !== session.status) return "status";
  if (once) return;
  if (!sameDetails(before, session)) return "status";
  if (before.lastActivityAt !== session.lastActivityAt) return "activity";
}

function reportsStatus(
  session: SessionRecord,
  baseline: Map<string, SessionRecord> | undefined,
  current: Map<string, SessionRecord>,
  options: RoundOptions,
) {
  const change = statusChange(session, baseline, options);
  if (!change) return false;
  const { id } = session;
  const window = options.activity.get(id);
  if (change === "status") {
    window?.cancel();
    return true;
  }
  const throttle = window ?? new ActivityWindow();
  options.activity.set(id, throttle);
  if (throttle.ready(options.wake)) {
    throttle.published();
    return true;
  }
  // Keep comparing against the published time until the trailing scan.
  current.set(id, {
    ...session,
    lastActivityAt: baseline?.get(id)?.lastActivityAt,
  });
  return false;
}

function callerEvents(
  session: SessionWithQuestions,
  before: SessionWithQuestions | undefined,
): SessionEvent[] {
  const events: SessionEvent[] = [];
  const sessionId = session.id;
  for (const { question, answer } of session.questions ?? []) {
    const previous = before?.questions?.find(
      (entry) => entry.question.id === question.id,
    );
    if (!previous)
      events.push({
        type: "question_asked",
        sessionId,
        at: question.at,
        questionId: question.id,
      });
    if (answer && !previous?.answer)
      events.push({
        type: "question_answered",
        sessionId,
        at: answer.at,
        questionId: answer.questionId,
        delivery: answer.delivery,
        autoApplied: answer.autoApplied,
      });
  }
  if (session.progress && session.progress.at !== before?.progress?.at)
    events.push({ ...session.progress, type: "progress", sessionId });
  return events.sort((left, right) =>
    "at" in left && "at" in right ? left.at.localeCompare(right.at) : 0,
  );
}

async function callerEventsAfter(
  session: SessionWithQuestions,
  before?: SessionWithQuestions,
) {
  if (session.eventWatermark === undefined)
    return callerEvents(session, before);
  const after = before?.eventWatermark ?? 0;
  if (after >= session.eventWatermark) return [];
  return (await readCallerEvents(session.id, session.eventWatermark))
    .filter((event) => (event.seq ?? 0) > after)
    .map((event) => ({ ...event, sessionId: session.id }));
}

async function* roundCallerEvents(
  sessions: SessionWithQuestions[],
  baseline: Map<string, SessionWithQuestions> | undefined,
  options: RoundOptions,
) {
  if (options.once) return;
  for (const session of sessions) {
    if (!matchesStatus(session, options.status)) continue;
    if (!baseline && session.eventWatermark === undefined) continue;
    yield* await callerEventsAfter(session, baseline?.get(session.id));
  }
}

async function* roundEvents(
  sessions: SessionRecord[],
  baseline: Map<string, SessionRecord> | undefined,
  current: Map<string, SessionRecord>,
  offsets: Map<string, number>,
  options: RoundOptions,
): AsyncGenerator<SessionEvent, void> {
  const removed = dropRemoved(baseline, current, offsets, options.activity);
  const sampled = new Set<string>();
  if (baseline) {
    yield* roundCallerEvents(sessions, baseline, options);
    yield* sampledEvents(sessions, baseline, offsets, sampled, options.status);
  }
  if (!options.once && (!baseline || removed)) {
    yield {
      type: "snapshot",
      sessions: sessions
        .filter((session) => matchesStatus(session, options.status))
        .map(publicSession),
    };
    if (!baseline) yield* roundCallerEvents(sessions, baseline, options);
    return;
  }
  for (const session of sessions) {
    if (options.signal?.aborted) return;
    if (sampled.has(session.id)) {
      options.activity.get(session.id)?.cancel();
      continue;
    }
    if (reportsStatus(session, baseline, current, options))
      yield { type: "status", session: publicSession(session) };
  }
}

export async function* watchSessions({
  dispatcher,
  exitOnFinish,
  id,
  once,
  signal,
  snapshots,
  persistOrphans,
  status,
}: WatchOptions): AsyncGenerator<SessionEvent, void> {
  if (signal?.aborted) return;
  const directory = sessionsDirectory();

  function inScope(session: SessionRecord) {
    return (
      (dispatcher === null || session.dispatcher === dispatcher) &&
      (id === undefined || session.id === id)
    );
  }

  // Subscribe before reading. Changes during a scan or a yield request another scan.
  let dirty = true;
  let resume: (() => void) | undefined;
  function wake() {
    dirty = true;
    resume?.();
  }
  let watcher: FSWatcher | undefined;
  let reconcile: ReturnType<typeof setTimeout> | undefined;
  function subscribe() {
    try {
      watcher = watch(directory, (_event, name) => {
        if (!name || name.endsWith(".json")) wake();
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
        clearTimeout(reconcile);
        reconcile = setTimeout(wake, 100);
      });
    } catch {
      // The directory may not exist yet, or the sandbox may only permit reads.
      // Poll until we can subscribe. listSessions still reports read failures.
    }
  }
  const activity = new Map<string, ActivityWindow>();
  function close() {
    for (const window of activity.values()) window.cancel();
    watcher?.close();
    clearTimeout(reconcile);
    signal?.removeEventListener("abort", close);
    wake();
  }
  signal?.addEventListener("abort", close, { once: true });

  // Returns undefined when the watch was aborted.
  async function scan() {
    if (!dirty)
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
    resume = undefined;
    if (signal?.aborted) return;
    if (!watcher) subscribe();
    // Also reconcile killed owners and missed notifications on an active watch.
    clearTimeout(reconcile);
    reconcile = setTimeout(wake, watcher ? 5_000 : 100);
    dirty = false;
    const sessions = (await listSessions(persistOrphans && inScope)).filter(
      inScope,
    );
    if (signal?.aborted) return;
    if (id !== undefined && sessions.length === 0)
      throw new Error(`Session ${id} was not found in the selected scope.`);
    return sessions;
  }
  function finished(sessions: SessionRecord[]) {
    return exitOnFinish && id !== undefined && isTerminal(sessions[0].status);
  }

  try {
    const offsets = new Map<string, number>();
    const options = { id, once, signal, status, activity, wake };
    let previous: Map<string, SessionRecord> | undefined;
    while (!signal?.aborted) {
      const sessions = await scan();
      if (!sessions) return;
      if (snapshots) {
        yield { type: "snapshot", sessions };
        continue;
      }
      const baseline = previous;
      previous = new Map(sessions.map((session) => [session.id, session]));
      const events = roundEvents(
        sessions,
        baseline,
        previous,
        offsets,
        options,
      );
      for await (const event of events) {
        if (once) {
          close();
          yield event;
          return;
        }
        yield event;
      }
      if (finished(sessions)) return;
    }
  } finally {
    close();
  }
}
