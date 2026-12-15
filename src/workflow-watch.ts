import { once as on } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { RunSummary, WorkflowStreamLine } from "./contract.ts";
import { sessionScope } from "./session-cli.ts";
import { scopedManifests } from "./workflow-commands.ts";
import {
  checkedHistory,
  journalAppendix,
  type Manifest,
  readManifest,
  type WorkflowEvent,
} from "./workflow-journal.ts";
import { RunProjection } from "./workflow-projection.ts";

class Cursor {
  projection: RunProjection;
  bytes = 0;
  last?: WorkflowEvent;
  constructor(m: Manifest, detail: boolean) {
    this.projection = new RunProjection(m, detail);
  }
  async observe(m: Manifest, dispatcher: string | null) {
    const events = await this.batch(m);
    let run = await this.projection.sample();
    // The continuation event is durable before the owner manifest is replaced.
    // An owner can also exit after our journal read, having written its outcome.
    if (run.epoch !== m.epoch || run.status === "interrupted") {
      const current = await scopedManifest(m.runId, dispatcher);
      for (const line of await this.batch(current)) events.push(line);
      run = await this.projection.sample();
    }
    return { events, run };
  }
  async batch(m: Manifest) {
    const batch = this.last
      ? journalAppendix(m.runId, this.bytes, this.last)
      : checkedHistory(m).history;
    const last = batch.events.at(-1) ?? this.last;
    if (!last || last.seq < m.lastSeq || last.epoch < m.epoch)
      throw Error("Workflow manifest is ahead of the journal.");
    this.projection.manifest = m;
    this.last = last;
    this.bytes += batch.bytes;
    const lines: WorkflowStreamLine[] = [];
    for (const record of batch.events) {
      const event = await this.projection.apply(record);
      if (event) lines.push({ version: 1, type: "event", event });
    }
    return lines;
  }
}
async function scopedManifest(id: string, dispatcher: string | null) {
  const m = await readManifest(id);
  if (dispatcher !== null && m.ownerDispatcher !== dispatcher)
    throw Error("Workflow is outside selected dispatcher scope.");
  return m;
}
export async function* watchDetail(
  id: string,
  dispatcher: string | null,
  once = false,
  interval = 500,
): AsyncGenerator<WorkflowStreamLine> {
  let cursor: Cursor | undefined;
  let previous: string | undefined;
  for (;;) {
    const m = await scopedManifest(id, dispatcher);
    const first = !cursor;
    cursor ??= new Cursor(m, true);
    const { events, run } = await cursor.observe(m, dispatcher);
    const serialized = JSON.stringify(run);
    if (first) {
      yield {
        version: 1,
        type: "tree",
        runId: id,
        throughSeq: cursor.last?.seq ?? 0,
        nodes: structuredClone(cursor.projection.tree.roots),
      };
      yield { version: 1, type: "run", run };
      previous = serialized;
    }
    yield* events;
    if (run.status !== "running") {
      // Recheck after replay, which may have paused while a continuation began.
      if (events.length) continue;
      yield { version: 1, type: "run", run };
      yield { version: 1, type: "end", runId: id, status: run.status };
      return;
    }
    if (serialized !== previous) {
      yield { version: 1, type: "run", run };
      previous = serialized;
    }
    if (once) return;
    await delay(interval);
  }
}
export async function* watchList(
  dispatcher: string | null,
  once = false,
  interval = 500,
): AsyncGenerator<WorkflowStreamLine> {
  const cursors = new Map<string, Cursor>();
  let previous: Map<string, string> | undefined;
  for (;;) {
    const runs: RunSummary[] = [];
    for (const m of await scopedManifests(dispatcher)) {
      const cursor = cursors.get(m.runId) ?? new Cursor(m, false);
      try {
        const { run } = await cursor.observe(m, dispatcher);
        runs.push(run);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      cursors.set(m.runId, cursor);
    }
    const current = new Map(
      runs.map((run) => [run.runId, JSON.stringify(run)]),
    );
    if (!previous) yield { version: 1, type: "snapshot", runs };
    else yield* changes(runs, previous, current, cursors);
    previous = current;
    if (once) return;
    await delay(interval);
  }
}
function* changes(
  runs: RunSummary[],
  previous: Map<string, string>,
  current: Map<string, string>,
  cursors: Map<string, Cursor>,
): Generator<WorkflowStreamLine> {
  for (const run of runs)
    if (current.get(run.runId) !== previous.get(run.runId))
      yield { version: 1, type: "run", run };
  for (const runId of previous.keys())
    if (!current.has(runId)) {
      cursors.delete(runId);
      yield { version: 1, type: "removed", runId };
    }
}
export async function workflowWatch(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      once: { type: "boolean" },
      dispatcher: { type: "string" },
      mine: { type: "boolean" },
      all: { type: "boolean" },
      id: { type: "string" },
    },
  });
  const scope = sessionScope(values);
  const stream =
    values.id === undefined
      ? watchList(scope, values.once)
      : watchDetail(values.id, scope, values.once);
  for await (const line of stream)
    if (!process.stdout.write(`${JSON.stringify(line)}\n`))
      await on(process.stdout, "drain");
}
