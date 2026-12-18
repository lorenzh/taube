import {
  closeSync,
  fdatasyncSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Caller, WorkflowEventData } from "./contract.ts";
import { taubeHome } from "./home.ts";
import { withFileLock } from "./session-lease.ts";
import { currentOwner, publishJson } from "./sessions.ts";
import { isRecord } from "./shared/record.ts";
import type { Fields } from "./workflow-format.ts";
import { checkJournalBytes, journalByteLimit } from "./workflow-lifecycle.ts";

export const runsDirectory = () => join(taubeHome(), "workflows");
export function isWorkflowRunId(id: string) {
  return /^wf-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
}
export function runDirectory(id: string) {
  if (!isWorkflowRunId(id)) throw Error("Invalid workflow run ID.");
  return join(runsDirectory(), id);
}
type Launch = {
  workflow: Fields;
  inputs: Fields;
  resolvedSettings?: Record<string, string>;
  cwd: string;
  settings: Fields;
  limits: Fields;
  ownerDispatcher: string | null;
  caller: Caller;
};
export type Totals = {
  dispatches: number;
  retries: number;
  schemaRetries: number;
  ms: number;
};
export type Manifest = Launch & {
  version: 1;
  runId: string;
  epoch: number;
  owner: Awaited<ReturnType<typeof currentOwner>>;
  startedAt: string;
  finishedAt: string | null;
  dispatcher: string;
  status: string;
  totals: Totals;
  lastSeq: number;
  result?: { epoch: number; terminalSeq: number; file: string };
};
export const internalRecordKinds = [
  "execution",
  "prompt_selected",
  "request_reserved",
  "spread_snapshot",
  "worktree_planned",
  "worktree_claimed",
] as const;
export type WriterRecordKind =
  | Exclude<keyof WorkflowEventData, "opaque">
  | (typeof internalRecordKinds)[number];

export class InvalidWorkflowJournal extends Error {}

function journalJson(source: string) {
  try {
    return JSON.parse(source);
  } catch {
    throw new InvalidWorkflowJournal("Invalid workflow journal JSON.");
  }
}

export type WorkflowEvent = {
  v: 1;
  runId: string;
  epoch: number;
  seq: number;
  at: string;
  path: string | null;
  type: string;
  data: Fields;
};

function validRecord(e: WorkflowEvent, id: string) {
  return (
    e?.v === 1 &&
    e.runId === id &&
    Number.isSafeInteger(e.seq) &&
    Number.isSafeInteger(e.epoch) &&
    typeof e.type === "string" &&
    (e.path === null ||
      (typeof e.path === "string" && !e.path.includes("*"))) &&
    isRecord(e.data) &&
    typeof e.at === "string" &&
    Number.isFinite(Date.parse(e.at)) &&
    new Date(e.at).toISOString() === e.at
  );
}
function follows(prev: WorkflowEvent | undefined, e: WorkflowEvent) {
  if (!prev)
    return (
      e.seq === 1 &&
      e.epoch === 1 &&
      e.type === "run_started" &&
      e.path === null
    );
  if (e.seq !== prev.seq + 1) return false;
  if (e.epoch === prev.epoch)
    return (
      prev.type !== "run_finished" &&
      !["run_started", "run_continued"].includes(e.type)
    );
  return (
    e.epoch === prev.epoch + 1 && e.type === "run_continued" && e.path === null
  );
}
export function replay(runId: string) {
  const file = join(runDirectory(runId), "events.jsonl");
  const buffer = readFileSync(file);
  return parseHistory(buffer, runId);
}
// Consume only complete appended lines. Retain the byte cursor on a torn write.
export function journalAppendix(
  runId: string,
  offset: number,
  previous: WorkflowEvent,
) {
  const fd = openSync(join(runDirectory(runId), "events.jsonl"), "r");
  try {
    const length = fstatSync(fd).size - offset;
    if (length < 0) throw Error("Workflow journal was truncated.");
    const buffer = Buffer.alloc(length);
    const n = length ? readSync(fd, buffer, 0, length, offset) : 0;
    return parseHistory(buffer.subarray(0, n), runId, previous);
  } finally {
    closeSync(fd);
  }
}
function parseHistory(buffer: Buffer, runId: string, previous?: WorkflowEvent) {
  const bytes = buffer.lastIndexOf(10) + 1;
  const events: WorkflowEvent[] = [];
  for (const line of buffer
    .subarray(0, bytes)
    .toString("utf8")
    .split("\n")
    .slice(0, -1)) {
    const e: WorkflowEvent = journalJson(line);
    if (e && typeof e.v === "number" && e.v !== 1)
      throw new InvalidWorkflowJournal(
        "Incompatible workflow journal version.",
      );
    if (!validRecord(e, runId) || !follows(events.at(-1) ?? previous, e))
      throw new InvalidWorkflowJournal("Invalid workflow journal sequence.");
    events.push(e);
  }
  return { events, bytes, torn: bytes !== buffer.length };
}

const reserve = 64 * 1024;
// Charge the envelope and newline before measuring the JSON string contents.
// Walk code points so the retained prefix never splits a surrogate pair.
function fitTerminalError(event: WorkflowEvent, available: number) {
  const error = event.data.error;
  if (event.type !== "run_finished" || typeof error !== "string") return;
  const envelope = { ...event, data: { ...event.data, error: "" } };
  const overhead = Buffer.byteLength(JSON.stringify(envelope)) + 1;
  // Even a JSON Unicode escape costs at most six bytes per UTF-16 code unit.
  const messageBudget = available - overhead;
  if (error.length * 6 <= messageBudget) return;
  const notice = " … [terminal diagnostic truncated]";
  const prefixBudget =
    Math.min(available, reserve) - overhead - Buffer.byteLength(notice);
  let bytes = 0;
  let end = 0;
  for (const point of error) {
    // Subtract the opening and closing JSON quotes around this code point.
    bytes += Buffer.byteLength(JSON.stringify(point)) - 2;
    if (bytes <= prefixBudget) end += point.length;
    if (bytes > messageBudget) {
      event.data = { ...event.data, error: error.slice(0, end) + notice };
      return;
    }
  }
}

export type WorkflowJournal = JournalWriter;
class JournalWriter {
  readonly dir: string;
  readonly manifest: Manifest;
  private fd: number | null;
  private bytes: number;
  private last?: WorkflowEvent;
  private failure?: Error;
  private maximum: number;
  constructor(
    manifest: Manifest,
    history: ReturnType<typeof replay>,
    maximum = journalByteLimit,
  ) {
    this.maximum = maximum;
    this.manifest = manifest;
    this.dir = runDirectory(manifest.runId);
    const file = join(this.dir, "events.jsonl");
    if (history.torn) truncateSync(file, history.bytes);
    this.fd = openSync(file, "a", 0o600);
    this.bytes = history.bytes;
    this.last = history.events.at(-1);
  }
  append(type: WriterRecordKind, path: string | null, data: Fields) {
    if (this.fd === null) throw Error("Workflow journal is closed.");
    if (this.failure) throw this.failure;
    const event: WorkflowEvent = {
      v: 1,
      runId: this.manifest.runId,
      epoch: this.manifest.epoch,
      seq: (this.last?.seq ?? 0) + 1,
      at: new Date().toISOString(),
      path,
      type,
      data,
    };
    if (!validRecord(event, this.manifest.runId) || !follows(this.last, event))
      throw Error("Invalid workflow epoch transition.");
    fitTerminalError(event, this.maximum - this.bytes);
    const line = `${JSON.stringify(event)}\n`;
    const bytes = this.bytes + Buffer.byteLength(line);
    const terminal = type === "limit_reached" || type === "run_finished";
    checkJournalBytes(
      bytes + (terminal ? 0 : reserve),
      path ?? "",
      this.maximum,
    );
    try {
      writeFileSync(this.fd, line);
      fdatasyncSync(this.fd);
    } catch (error) {
      this.failure = error instanceof Error ? error : Error(String(error));
      throw error;
    }
    this.last = event;
    this.bytes = bytes;
    return event;
  }
  close() {
    const fd = this.fd;
    this.fd = null;
    if (fd !== null) closeSync(fd);
  }
}
export function historyTotals(
  events: WorkflowEvent[],
  startedAt: string,
): Totals {
  const totals = { dispatches: 0, retries: 0, schemaRetries: 0, ms: 0 };
  let epochStart = startedAt;
  for (const event of events) {
    if (event.type === "run_continued") epochStart = event.at;
    if (event.type === "run_finished") Object.assign(totals, event.data.totals);
    if (event.type !== "dispatch_started") continue;
    totals.dispatches++;
    if (event.data.retry) totals.retries++;
    else if (event.data.correction) totals.schemaRetries++;
  }
  if (events.at(-1)?.type !== "run_finished")
    totals.ms += Math.max(0, Date.now() - Date.parse(epochStart));
  return totals;
}
export async function readManifest(id: string): Promise<Manifest> {
  const m = journalJson(
    await readFile(join(runDirectory(id), "run.json"), "utf8"),
  );
  if (!isRecord(m) || m.version !== 1 || m.runId !== id || m.dispatcher !== id)
    throw new InvalidWorkflowJournal("Invalid workflow manifest.");
  return m as Manifest;
}
export function checkedHistory(manifest: Manifest) {
  const history = replay(manifest.runId);
  const last = history.events.at(-1);
  if (!last || manifest.epoch > last.epoch || manifest.lastSeq > last.seq)
    throw Error("Workflow manifest is ahead of the journal.");
  return { history, last };
}
export async function lockedRun<T>(
  id: string,
  work: () => Promise<T>,
  timeout = 0,
) {
  const result = await withFileLock(
    join(runDirectory(id), "writer.lock"),
    work,
    timeout,
    true,
  );
  if (result === undefined) throw Error("Workflow writer is busy.");
  return result;
}
export async function createRun<T>(
  id: string,
  launch: Launch,
  work: (journal: WorkflowJournal) => Promise<T>,
  maximum = journalByteLimit,
) {
  const dir = runDirectory(id);
  await mkdir(runsDirectory(), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  await (await open(join(dir, "writer.lock"), "wx", 0o600)).close();
  return lockedRun(id, async () => {
    const manifest: Manifest = {
      ...launch,
      version: 1,
      runId: id,
      epoch: 1,
      owner: await currentOwner(),
      dispatcher: id,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: "running",
      totals: { dispatches: 0, retries: 0, schemaRetries: 0, ms: 0 },
      lastSeq: 0,
    };
    const journal = new JournalWriter(
      manifest,
      {
        events: [],
        bytes: 0,
        torn: false,
      },
      Math.min(journalByteLimit, maximum),
    );
    try {
      journal.append("run_started", null, {});
      manifest.lastSeq = 1;
      await publishJson(join(dir, "run.json"), manifest);
      return await work(journal);
    } finally {
      journal.close();
    }
  });
}

// The continuation owner chooses whether an epoch may start. This is the only
// way to acquire an existing journal for append, including torn-tail repair.
export function withRunWriter<T>(
  id: string,
  work: (writer: WorkflowJournal, history: WorkflowEvent[]) => Promise<T>,
) {
  return lockedRun(id, async () => {
    const manifest = await readManifest(id);
    const { history, last } = checkedHistory(manifest);
    const writer = new JournalWriter(
      {
        ...manifest,
        epoch: last.epoch,
        lastSeq: last.seq,
        totals: historyTotals(history.events, manifest.startedAt),
      },
      history,
    );
    try {
      return await work(writer, history.events);
    } finally {
      writer.close();
    }
  });
}
