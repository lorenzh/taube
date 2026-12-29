import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { ownerState, publishJson } from "./sessions.ts";
import type { Fields } from "./workflow-format.ts";
import {
  checkedHistory,
  lockedRun,
  type Manifest,
  readManifest,
  runDirectory,
  type Totals,
  type WorkflowEvent,
} from "./workflow-journal.ts";

type Summary = {
  path: string;
  status: string;
  dispatches: number;
  ms: number;
  children?: Summary[];
};
export function projection(events: WorkflowEvent[]) {
  const steps: Summary[] = [];
  const byPath = new Map<string, Summary>();
  const values: Fields = Object.create(null);
  let output: unknown = null;
  for (const { path, type, data } of events) {
    if (type === "run_output") output = data.output;
    if (path === null) continue;
    if (type === "step_started" && !byPath.has(path)) {
      addStep(path, steps, byPath);
    }
    const row = byPath.get(path);
    if (type === "step_finished" && row) {
      finishStep(row, data, values);
    }
    if (type === "dispatch_started" && row) row.dispatches++;
  }
  for (const step of steps) sumChildren(step);
  return { steps, values, output };
}
export function terminalResult(manifest: Manifest, events: WorkflowEvent[]) {
  const last = events.at(-1);
  if (last?.type !== "run_finished") return null;
  const { steps } = projection(events);
  const output =
    events.findLast((e) => e.epoch === last.epoch && e.type === "run_output")
      ?.data.output ?? null;
  const checkout = events.find((e) => e.type === "run_worktree")?.data;
  return {
    ...(checkout && {
      worktree: { path: checkout.path, branch: checkout.branch },
    }),
    runId: manifest.runId,
    status: String(last.data.status),
    output: last.data.status === "completed" ? output : null,
    error: last.data.error,
    ...(last.data.failure ? { failure: last.data.failure } : {}),
    problems: Array.isArray(last.data.problems) ? last.data.problems : [],
    totals: last.data.totals as Totals,
    steps,
    journal: runDirectory(manifest.runId),
  };
}
export type TerminalResult = NonNullable<ReturnType<typeof terminalResult>>;
export async function publishTerminal(
  manifest: Manifest,
  last: WorkflowEvent,
  result: TerminalResult,
) {
  const file = `result-${last.epoch}.json`;
  const binding = { epoch: last.epoch, terminalSeq: last.seq };
  const dir = runDirectory(manifest.runId);
  await publishJson(join(dir, file), {
    runId: manifest.runId,
    ...binding,
    result,
  });
  await publishJson(join(dir, "run.json"), {
    ...manifest,
    epoch: last.epoch,
    status: result.status,
    finishedAt: last.at,
    lastSeq: last.seq,
    totals: result.totals,
    result: { ...binding, file },
  });
}
// A reader repairs the projection only under the same lock as the epoch writer.
export async function recoverResult(id: string, timeout = 0) {
  return lockedRun(
    id,
    async () => {
      const manifest = await readManifest(id);
      const {
        history: { events },
      } = checkedHistory(manifest);
      return recoverLockedResult(manifest, events);
    },
    timeout,
  );
}
export async function recoverLockedResult(
  manifest: Manifest,
  events: WorkflowEvent[],
) {
  const result = terminalResult(manifest, events);
  if (!result) return null;
  const last = events[events.length - 1];
  if (!(await alreadyPublished(manifest, last, result)))
    await publishTerminal(manifest, last, result);
  return result;
}
export class PublicationFailure extends Error {
  result: TerminalResult;
  constructor(result: TerminalResult, cause: unknown) {
    super(`Could not publish workflow result: ${cause}`, { cause });
    this.result = result;
  }
}

function addStep(path: string, steps: Summary[], byPath: Map<string, Summary>) {
  const row = { path, status: "running", dispatches: 0, ms: 0 };
  const parent = byPath.get(path.replace(/(?:#\d+\.\w+|\[\d+\]|\/\w+)$/, ""));
  if (parent) {
    parent.children ??= [];
    parent.children.push(row);
  } else steps.push(row);
  byPath.set(path, row);
}

function finishStep(row: Summary, data: Fields, values: Fields) {
  row.status = String(data.status);
  row.ms += Number(data.ms);
  if (Object.hasOwn(data, "value")) values[row.path] = data.value;
}

function sumChildren(step: Summary): number {
  for (const child of step.children ?? [])
    step.dispatches += sumChildren(child);
  return step.dispatches;
}

export async function alreadyPublished(
  m: Manifest,
  last: WorkflowEvent,
  result: TerminalResult,
) {
  const file = `result-${last.epoch}.json`;
  if (
    m.epoch !== last.epoch ||
    m.lastSeq !== last.seq ||
    m.result?.file !== file ||
    m.result?.epoch !== last.epoch ||
    m.result?.terminalSeq !== last.seq
  )
    return false;
  try {
    const saved = JSON.parse(
      await readFile(join(runDirectory(m.runId), file), "utf8"),
    );
    return (
      saved.runId === m.runId &&
      saved.epoch === last.epoch &&
      saved.terminalSeq === last.seq &&
      isDeepStrictEqual(saved.result, result)
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

// A read-only observer cannot pin writer.lock or repair the result projection.
// A published result is sufficient only if the journal and manifest still agree.
async function observePublished(id: string) {
  for (;;) {
    const manifest = await readManifest(id);
    const { last, history } = checkedHistory(manifest);
    const result = terminalResult(manifest, history.events);
    if (result && (await alreadyPublished(manifest, last, result))) {
      if (isDeepStrictEqual(manifest, await readManifest(id))) return result;
      continue;
    }
    if ((await ownerState(manifest.owner)) !== "alive") {
      // The writer can exit after publishing between our two reads.
      if (!isDeepStrictEqual(manifest, await readManifest(id))) continue;
      throw Error(
        "Cannot verify workflow completion. Retry with write access to the workflow store to check the writer lock and recover the result.",
      );
    }
    await delay(250);
  }
}

export async function waitResult(id: string) {
  try {
    return await recoverResult(id, Infinity);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EROFS" && code !== "EACCES" && code !== "EPERM") throw error;
    return observePublished(id);
  }
}
