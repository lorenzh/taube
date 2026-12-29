import { once as on } from "node:events";
import { lstat, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { parseCommandArgs } from "./commands/parse-args.ts";
import type { RunSummary, WorkflowStreamLine } from "./contract.ts";
import { sessionScope } from "./session-cli.ts";

import {
  checkedHistory,
  InvalidWorkflowJournal,
  isWorkflowRunId,
  journalAppendix,
  type Manifest,
  readManifest,
  runDirectory,
  runsDirectory,
  type WorkflowEvent,
} from "./workflow-journal.ts";
import { RunProjection } from "./workflow-projection.ts";

class Cursor {
  projection: RunProjection;
  bytes = 0;
  last?: WorkflowEvent;
  events: WorkflowStreamLine[] = [];
  constructor(m: Manifest, detail: boolean) {
    this.projection = new RunProjection(m, detail);
  }
  async observe(m: Manifest, dispatcher: string | null) {
    const batch = this.last
      ? journalAppendix(m.runId, this.bytes, this.last)
      : checkedHistory(m).history;
    const last = batch.events.at(-1) ?? this.last;
    if (!last || last.seq < m.lastSeq || last.epoch !== m.epoch) return;
    const candidate = batch.events.length
      ? this.projection.fork(m)
      : this.projection;
    const events: WorkflowStreamLine[] = [];
    for (const record of batch.events) {
      const event = await candidate.apply(record);
      if (event) events.push({ version: 1, type: "event", event });
    }
    const manifest = await scopedManifest(m.runId, dispatcher);
    if (manifest.epoch !== last.epoch || manifest.lastSeq > last.seq) return;
    const run = await candidate.sample(manifest);
    if (
      run.status === "interrupted" &&
      journalAppendix(m.runId, this.bytes + batch.bytes, last).events.length
    )
      return;
    candidate.manifest = manifest;
    this.projection = candidate;
    this.last = last;
    this.bytes += batch.bytes;
    this.events = events;
    return run;
  }
  takeEvents() {
    const events = this.events;
    this.events = [];
    return events;
  }
}
async function scopedManifest(id: string, dispatcher: string | null) {
  const m = await readManifest(id);
  if (dispatcher !== null && m.ownerDispatcher !== dispatcher)
    throw new ScopeRevoked();
  return m;
}

class ScopeRevoked extends Error {}
class ObservationFailed extends Error {}

const waits = [100, 200, 400, 800, 1000];

function diagnostic(
  mode: "list" | "detail",
  event: string,
  fields: Record<string, string | number>,
) {
  process.stderr.write(
    `taube.workflow.v1 ${JSON.stringify({ mode, event, ...fields })}\n`,
  );
}

async function retryObservation<T>(
  mode: "list" | "detail",
  read: () => Promise<T | undefined>,
): Promise<T> {
  for (const wait of [0, ...waits]) {
    if (wait) await delay(wait);
    try {
      const result = await read();
      if (result !== undefined) return result;
    } catch (error) {
      if (
        error instanceof ScopeRevoked ||
        error instanceof InvalidWorkflowJournal
      )
        throw error;
    }
  }
  diagnostic(mode, "failed", { code: "observation_failed" });
  throw new ObservationFailed("Workflow journal observation failed.");
}

function sameSummary(current: RunSummary, previous?: RunSummary) {
  if (current.status !== "running" || previous?.status !== "running")
    return isDeepStrictEqual(current, previous);
  return isDeepStrictEqual(
    { ...current, totals: { ...current.totals, ms: previous.totals.ms } },
    previous,
  );
}

export async function* watchDetail(
  id: string,
  dispatcher: string | null,
  once = false,
  interval = 500,
): AsyncGenerator<WorkflowStreamLine> {
  let cursor: Cursor | undefined;
  let previous: RunSummary | undefined;
  for (;;) {
    const first = !cursor;
    const run = await retryObservation("detail", async () => {
      const m = await scopedManifest(id, dispatcher);
      cursor ??= new Cursor(m, true);
      return cursor.observe(m, dispatcher);
    });
    if (!cursor) throw new ObservationFailed();
    const events = cursor.takeEvents();
    if (first) {
      yield {
        version: 1,
        type: "tree",
        runId: id,
        throughSeq: cursor.last?.seq ?? 0,
        nodes: structuredClone(cursor.projection.tree.roots),
      };
      yield { version: 1, type: "run", run };
      previous = run;
    }
    yield* events;
    if (run.status !== "running") {
      // Recheck after replay, which may have paused while a continuation began.
      if (events.length) continue;
      yield { version: 1, type: "run", run };
      yield { version: 1, type: "end", runId: id, status: run.status };
      return;
    }
    if (!sameSummary(run, previous)) {
      yield { version: 1, type: "run", run };
      previous = run;
    }
    if (once) return;
    await delay(interval);
  }
}
async function enumerateRuns(emptyHome: boolean) {
  const entries = await readdir(runsDirectory(), { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (emptyHome && error.code === "ENOENT") return [];
      throw error;
    },
  );
  return entries
    .filter((entry) => entry.isDirectory() && isWorkflowRunId(entry.name))
    .map((entry) => entry.name);
}

class ListObservation {
  private cursors = new Map<string, Cursor>();
  private episodes = new Map<string, { failures: number; episode?: number }>();
  private serial = 0;
  current = new Map<string, RunSummary>();
  private dispatcher: string | null;
  private once: boolean;
  constructor(dispatcher: string | null, once: boolean) {
    this.dispatcher = dispatcher;
    this.once = once;
  }
  private delayed(id: string) {
    const problem = this.episodes.get(id) ?? { failures: 0 };
    this.episodes.set(id, problem);
    if (++problem.failures === 6) {
      problem.episode = ++this.serial;
      diagnostic("list", "delayed", { episode: this.serial });
    }
  }
  private resolved(id: string, event: "recovered" | "closed") {
    const episode = this.episodes.get(id)?.episode;
    this.episodes.delete(id);
    if (episode) diagnostic("list", event, { episode });
  }
  private remove(id: string) {
    this.current.delete(id);
    this.cursors.delete(id);
    this.resolved(id, "closed");
  }
  private async observe(id: string) {
    const m = await scopedManifest(id, this.dispatcher);
    const cursor = this.cursors.get(id) ?? new Cursor(m, false);
    const run = await cursor.observe(m, this.dispatcher);
    if (run) this.cursors.set(id, cursor);
    return run;
  }
  private async readRun(id: string) {
    try {
      const run = this.once
        ? await retryObservation("list", () => this.observe(id))
        : await this.observe(id);
      if (run) {
        this.current.set(id, run);
        this.resolved(id, "recovered");
      } else if (this.current.has(id)) this.delayed(id);
    } catch (error) {
      if (error instanceof ScopeRevoked) this.remove(id);
      else if (this.once) throw error;
      else if (this.current.has(id)) this.delayed(id);
    }
  }
  private async checkAbsent(id: string) {
    try {
      await lstat(runDirectory(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.remove(id);
      else this.delayed(id);
    }
  }
  async poll() {
    const enumerate = () => enumerateRuns(this.current.size === 0);
    let ids: string[];
    try {
      ids = this.once
        ? await retryObservation("list", enumerate)
        : await enumerate();
      this.resolved("", "recovered");
    } catch (error) {
      if (this.once) throw error;
      this.delayed("");
      return;
    }
    const listed = new Set(ids);
    for (const id of new Set([...this.current.keys(), ...this.episodes.keys()]))
      if (id && !listed.has(id)) await this.checkAbsent(id);
    for (const id of ids) await this.readRun(id);
  }
}

export async function* watchList(
  dispatcher: string | null,
  once = false,
  interval = 500,
): AsyncGenerator<WorkflowStreamLine> {
  const view = new ListObservation(dispatcher, once);
  let previous: Map<string, RunSummary> | undefined;
  for (;;) {
    await view.poll();
    const current = new Map(view.current);
    const runs = [...current.values()].sort(
      (a, b) =>
        b.startedAt.localeCompare(a.startedAt) ||
        a.runId.localeCompare(b.runId),
    );
    if (!previous) yield { version: 1, type: "snapshot", runs };
    else yield* changes(runs, previous, current);
    previous = current;
    if (once) return;
    await delay(interval);
  }
}
function* changes(
  runs: RunSummary[],
  previous: Map<string, RunSummary>,
  current: Map<string, RunSummary>,
): Generator<WorkflowStreamLine> {
  for (const run of runs)
    if (!sameSummary(run, previous.get(run.runId)))
      yield { version: 1, type: "run", run };
  for (const runId of previous.keys())
    if (!current.has(runId)) {
      yield { version: 1, type: "removed", runId };
    }
}
export async function workflowWatch(args: string[]) {
  const { values } = parseCommandArgs({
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
  try {
    for await (const line of stream)
      if (!process.stdout.write(`${JSON.stringify(line)}\n`))
        await on(process.stdout, "drain");
  } catch (error) {
    if (!(error instanceof ObservationFailed || error instanceof ScopeRevoked))
      throw error;
    return 1;
  }
  return 0;
}
