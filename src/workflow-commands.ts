import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseCommandArgs } from "./commands/parse-args.ts";
import { stopSession } from "./session-channel.ts";
import { sessionScope, stopRecord } from "./session-cli.ts";
import { isActive, listSessions, ownerState } from "./sessions.ts";
import {
  checkedHistory,
  historyTotals,
  lockedRun,
  readManifest,
  replay,
  runDirectory,
  runsDirectory,
} from "./workflow-journal.ts";
import { projection, terminalResult } from "./workflow-result.ts";

function integer(value: string | undefined, fallback: number, min: number) {
  if (value === undefined) return fallback;
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < min
  )
    throw Error("Invalid integer option.");
  return Number(value);
}
async function status(id: string, values = false) {
  const manifest = await readManifest(id);
  const {
    history: { events },
    last,
  } = checkedHistory(manifest);
  const result = terminalResult(manifest, events);
  const state =
    result?.status ??
    ((await ownerState(manifest.owner)) === "dead" ? "interrupted" : "running");
  const totals = result?.totals ?? historyTotals(events, manifest.startedAt);
  const epoch = last?.epoch ?? manifest.epoch;
  return {
    runId: id,
    epoch,
    status: state,
    ownerDispatcher: manifest.ownerDispatcher,
    dispatcher: id,
    caller: manifest.caller,
    startedAt: manifest.startedAt,
    finishedAt: result ? last?.at : null,
    totals,
    lastSeq: last?.seq ?? 0,
    ...(values && {
      values: projection(events).values,
    }),
  };
}
// A caller that observed one epoch can bind its confirmed stop to that epoch.
// A stale condition is refused before the request reaches the successor's
// control channel or any of its child sessions, and reports the epoch the run
// has reached so the caller can observe it again.
const staleEpoch = (epoch: number) =>
  ({ stopping: false, stale: true, epoch }) as const;
async function stop(id: string, expected?: number) {
  const manifest = await readManifest(id);
  const { last } = checkedHistory(manifest);
  const observed = last?.epoch ?? manifest.epoch;
  if (expected !== undefined && expected !== observed)
    return staleEpoch(observed);
  if (last?.type === "run_finished") return { stopping: false };
  const state = await ownerState(manifest.owner);
  if (state === "unknown") throw Error("Workflow owner identity is unknown.");
  if (last?.epoch !== manifest.epoch)
    throw Error("Workflow ownership has not been published for this epoch.");
  if (state === "alive") {
    await stopSession(
      id,
      join(runDirectory(id), `control-${manifest.epoch}.json`),
    );
    return { stopping: true };
  }
  return lockedRun(id, async () => {
    const current = await readManifest(id);
    const history = checkedHistory(current).history.events;
    // A continuation between the observation and this mutation invalidates the
    // condition even though the cleanup path already selected the dead owner.
    const epoch = history.at(-1)?.epoch ?? current.epoch;
    if (expected !== undefined && expected !== epoch) return staleEpoch(epoch);
    if (history.at(-1)?.type === "run_finished") return { stopping: false };
    if (
      current.epoch !== manifest.epoch ||
      (await ownerState(current.owner)) !== "dead"
    )
      throw Error("Workflow ownership changed.");
    const requests = new Set(
      history
        .filter((e) => e.type === "dispatch_started")
        .map((e) => e.data.requestId),
    );
    const children = (await listSessions()).filter(
      (s) =>
        s.dispatcher === id && requests.has(s.requestId) && isActive(s.status),
    );
    for (const session of children) await stopRecord(session, false);
    return { stopping: children.length > 0 };
  });
}

export async function scopedManifests(dispatcher: string | null) {
  const names = await readdir(runsDirectory(), { withFileTypes: true }).catch(
    (e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    },
  );
  const rows = [];
  for (const entry of names) {
    if (!entry.isDirectory() || !entry.name.startsWith("wf-")) continue;
    const manifest = await readManifest(entry.name).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!manifest) continue;
    if (dispatcher === null || manifest.ownerDispatcher === dispatcher)
      rows.push(manifest);
  }
  rows.sort(
    (a, b) =>
      b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId),
  );
  return rows;
}
export async function listWorkflowRuns(
  dispatcher: string | null,
  limit: number,
) {
  const rows = await scopedManifests(dispatcher);
  const selected = [];
  for (const manifest of rows.slice(0, limit))
    selected.push(await status(manifest.runId));
  return selected;
}
export async function workflowRead(command: string, args: string[]) {
  if (command === "status") {
    const { positionals, values } = parseCommandArgs({
      args,
      allowPositionals: true,
      options: {
        values: { type: "boolean" },
        limit: { type: "string" },
        mine: { type: "boolean" },
        all: { type: "boolean" },
        dispatcher: { type: "string" },
      },
    });
    if (positionals.length === 0 && !values.values)
      return listWorkflowRuns(
        sessionScope(values),
        integer(values.limit, 50, 1),
      );
    if (
      positionals.length === 1 &&
      Object.keys(values).every((k) => k === "values")
    )
      return status(positionals[0], values.values);
    throw Error("Use status RUN [--values] or select a dispatcher for a list.");
  }
  const options: Record<string, { type: "string" }> = {};
  if (command === "journal") options.tail = { type: "string" };
  if (command === "stop") options.epoch = { type: "string" };
  const { values, positionals } = parseCommandArgs({
    args,
    allowPositionals: true,
    options,
  });
  if (positionals.length !== 1) throw Error("Supply one workflow run ID.");
  const [id] = positionals;
  if (command === "stop") {
    const epoch = values.epoch as string | undefined;
    return stop(id, epoch === undefined ? undefined : integer(epoch, 1, 1));
  }
  const tail = integer(values.tail as string | undefined, Infinity, 0);
  const { events } = replay(id);
  return { runId: id, events: events.slice(Math.max(0, events.length - tail)) };
}
