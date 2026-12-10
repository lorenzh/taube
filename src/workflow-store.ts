import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type CallerFlags, resolveCaller } from "./caller.ts";
import { openSessionChannel } from "./session-channel.ts";
import { currentDispatcher } from "./session-cli.ts";
import { currentOwner, publishJson } from "./sessions.ts";
import type { Fields } from "./workflow-format.ts";
import {
  checkedHistory,
  createRun,
  historyTotals,
  type Manifest,
  readManifest,
  replay,
  runDirectory,
  type Totals,
  type WorkflowEvent,
  type WorkflowJournal,
  withRunWriter,
} from "./workflow-journal.ts";
import { WorkflowLimit } from "./workflow-lifecycle.ts";
import { authorizedCaller } from "./workflow-permissions.ts";
import { WorkflowReplay } from "./workflow-replay.ts";
import {
  PublicationFailure,
  projection,
  publishTerminal,
  recoverLockedResult,
  terminalResult,
} from "./workflow-result.ts";
import { runWorkflow } from "./workflow-run.ts";
import { WorkflowTrees } from "./workflow-trees.ts";
import { validateWorkflow } from "./workflow-validate.ts";

type Program = Parameters<typeof runWorkflow>[0];
type Options = Parameters<typeof runWorkflow>[1];
async function execute(
  journal: WorkflowJournal,
  program: Program,
  options: Options,
) {
  const { runId, epoch } = journal.manifest;
  const start = Date.now();
  let stop: (() => void) | undefined;
  const channel = await openSessionChannel(
    runId,
    (request) => {
      if (request.type !== "stop" || !stop) return false;
      stop();
      return true;
    },
    join(journal.dir, `control-${epoch}.json`),
  );
  const heartbeat = setInterval(
    () => console.error(`${runId} running ${Date.now() - start} ms`),
    30000,
  );
  const event = (type: string, path: string | null, data: Fields) => {
    journal.append(type, path, data);
    if (type === "step_started" || type === "step_finished")
      console.error(`${runId} ${type} ${path}`);
  };
  try {
    const trees =
      options.trees ??
      (options.worktree
        ? await WorkflowTrees.create(journal, options.cwd)
        : undefined);
    const outcome = await runWorkflow(program, {
      ...options,
      cwd: trees?.checkout.cwd ?? options.cwd,
      trees,
      runId,
      event,
      onReady: (fn) => {
        stop = fn;
        options.registered?.({
          runId,
          status: "running",
          journal: journal.dir,
        });
      },
    });
    stop = undefined;
    return {
      ...outcome,
      totals: {
        ...outcome.totals,
        ms: (options.replay?.manifest.totals.ms ?? 0) + Date.now() - start,
      },
    };
  } finally {
    clearInterval(heartbeat);
    await channel.close();
  }
}
function emptyTotals() {
  return { dispatches: 0, retries: 0, schemaRetries: 0, ms: 0 };
}
async function finalize(
  journal: WorkflowJournal,
  program: Program,
  options: Options,
) {
  const outcome = await execute(journal, program, options).catch(
    (e: unknown) => ({
      status: "failed",
      error: String(e),
      totals: historyTotals(
        replay(journal.manifest.runId).events,
        journal.manifest.startedAt,
      ),
    }),
  );
  try {
    return await commitOutcome(journal, outcome);
  } catch (error) {
    if (error instanceof PublicationFailure) throw error;
    const manifest = journal.manifest;
    const { events } = replay(manifest.runId);
    const committed = terminalResult(manifest, events);
    const result = committed ?? {
      runId: manifest.runId,
      status: "failed",
      output: null,
      error: String(error),
      problems: [],
      totals: outcome.totals,
      steps: projection(events).steps,
      journal: journal.dir,
    };
    throw new PublicationFailure(result, error);
  }
}

export async function commitOutcome(
  journal: WorkflowJournal,
  outcome: {
    error: null | string | ReturnType<WorkflowLimit["toJSON"]>;
    status: string;
    totals: Totals;
  },
) {
  const { error, status, totals } = outcome;
  if (typeof error === "object" && error?.code === "limit_reached")
    journal.append("limit_reached", null, error);

  const manifest = journal.manifest;
  const { events } = replay(manifest.runId);
  let last: ReturnType<WorkflowJournal["append"]>;
  try {
    last = journal.append("run_finished", null, { status, error, totals });
  } catch (cause) {
    // A sync error can occur after a complete line has reached the journal.
    const committed = terminalResult(manifest, replay(manifest.runId).events);
    if (committed) throw new PublicationFailure(committed, cause);
    throw cause;
  }
  events.push(last);
  const result = terminalResult(manifest, events);
  if (!result) throw Error("Missing terminal workflow event.");
  try {
    await publishTerminal(manifest, last, result);
  } catch (e) {
    throw new PublicationFailure(result, e);
  }
  return result;
}
export async function storedWorkflow(
  program: Program,
  options: Options,
  flags: CallerFlags,
) {
  const caller = resolveCaller(process.env, flags);
  const ownerDispatcher = currentDispatcher(undefined, caller);
  const runId = `wf-${randomUUID()}`;
  console.error(`${runId} started`);
  let committed: ReturnType<typeof terminalResult> = null;
  try {
    const result = await createRun(
      runId,
      {
        workflow: program.raw,
        inputs: program.inputs,
        cwd: options.cwd,
        limits: program.result.limits,
        settings: {
          name: options.name ?? null,
          file: options.file ?? null,
          ...(options.worktree && { worktree: true }),
          edits: options.edits,
          ...(options.callerPermissions && { permissionMode: "caller" }),
          stub: options.stub !== undefined,
        },
        caller,
        ownerDispatcher,
      },
      async (journal) => {
        const result = await finalize(journal, program, {
          ...options,
          caller: caller.source === "provided" ? caller : undefined,
        });
        committed = result;
        return result;
      },
    );
    return { result, publicationFailed: false };
  } catch (e) {
    if (e instanceof PublicationFailure) {
      console.error(e.message);
      return { result: e.result, publicationFailed: true };
    }
    if (committed) {
      console.error(String(e));
      return { result: committed, publicationFailed: true };
    }
    const error = e instanceof WorkflowLimit ? e.toJSON() : String(e);
    return {
      result: {
        runId,
        status: "failed",
        error,
        output: null,
        journal: runDirectory(runId),
        problems: [],
        steps: [],
        totals: emptyTotals(),
      },
      publicationFailed: true,
    };
  }
}

export async function continueWorkflow(id: string, flags: CallerFlags = {}) {
  const observed = checkedHistory(await readManifest(id)).last;
  return withRunWriter(id, async (journal, history) => {
    const m = journal.manifest;
    if (observed.seq !== history.at(-1)?.seq)
      throw Error("Workflow epoch changed before admission.");
    const callerPermissions = m.settings.permissionMode === "caller";
    const caller = continuationCaller(m, flags);
    const program = await continuedProgram(m, history);
    const restore = new WorkflowReplay(m, history);
    if (m.totals.ms >= program.result.limits.runTimeout * 1000)
      throw Error("Workflow reached runTimeout.");
    if (restore.executions >= 10000)
      throw Error("Workflow reached maxExecutions.");
    await restore.prepare();
    const trees = m.settings.worktree
      ? await WorkflowTrees.reopen(journal)
      : undefined;
    if (trees) await trees.checkPending(restore.pending);
    await recoverLockedResult(m, history);
    const owner = await currentOwner();
    m.epoch++;
    const start = journal.append("run_continued", null, {});
    delete m.result;
    Object.assign(m, {
      owner,
      status: "running",
      finishedAt: null,
      lastSeq: start.seq,
    });
    await publishJson(join(journal.dir, "run.json"), m);
    console.error(`${id} continued`);
    return finalize(journal, program, {
      cwd: m.cwd,
      trees,
      worktree: !!trees,
      edits: m.settings.edits === true,
      callerPermissions,
      caller,
      replay: restore,
    });
  });
}

async function continuedProgram(m: Manifest, history: WorkflowEvent[]) {
  const last = history.at(-1);
  if (last?.type !== "run_finished" || last.data.status !== "failed")
    throw Error("Only a durably failed workflow can continue.");
  const { error } = last.data;
  if (typeof error === "object" && error && "limit" in error)
    throw Error(`Workflow limit reached: ${JSON.stringify(error)}`);
  const program = await validateWorkflow(
    JSON.stringify(m.workflow),
    m.cwd,
    [],
    false,
    {
      worktree: m.settings.worktree === true,
      writes:
        m.settings.edits === true || m.settings.permissionMode === "caller",
    },
  );
  if (!program.result.ok) throw Error(JSON.stringify(program.result.problems));
  program.inputs = m.inputs;
  for (const [name, value] of Object.entries(m.limits)) {
    if (!Number.isSafeInteger(value) || typeof value !== "number")
      throw Error("Invalid saved limit.");
    program.result.limits[name] = value;
  }
  return program;
}

function continuationCaller(m: Manifest, flags: CallerFlags) {
  if (m.settings.permissionMode === "caller") {
    const actual = authorizedCaller(m, flags);
    return actual.source === "provided" ? actual : undefined;
  }
  return m.caller.source === "unknown" ? undefined : m.caller;
}
