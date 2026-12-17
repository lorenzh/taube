import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { type CallerFlags, resolveCaller } from "./caller.ts";
import { DispatchError } from "./dispatch-error.ts";
import { openSessionChannel } from "./session-channel.ts";
import { currentDispatcher } from "./session-cli.ts";
import { currentOwner, ownerState, publishJson } from "./sessions.ts";
import { isRecord } from "./shared/record.ts";
import { WorkflowPreflightFailure } from "./workflow/modes.ts";
import { type Fields, fields, type Problem } from "./workflow-format.ts";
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
  type WriterRecordKind,
  withRunWriter,
} from "./workflow-journal.ts";
import { WorkflowLimit } from "./workflow-lifecycle.ts";
import { authorizedCaller } from "./workflow-permissions.ts";
import { WorkflowReplay } from "./workflow-replay.ts";
import {
  alreadyPublished,
  PublicationFailure,
  projection,
  publishTerminal,
  terminalResult,
} from "./workflow-result.ts";
import { prepareWorkflowModes, runWorkflow } from "./workflow-run.ts";
import { WorkflowStubs } from "./workflow-stubs.ts";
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
  const event = (type: WriterRecordKind, path: string | null, data: Fields) => {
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
    failure?: { code: string };
    problems?: Problem[];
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
    last = journal.append("run_finished", null, {
      status,
      error,
      totals,
      failure: outcome.failure,
      problems: outcome.problems,
    });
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
        resolvedSettings: program.resolvedSettings,
        cwd: options.cwd,
        limits: program.result.limits,
        settings: {
          name: options.name ?? null,
          file: options.file ?? null,
          ...(options.worktree && { worktree: true }),
          edits: options.edits,
          ...(options.callerPermissions && { permissionMode: "caller" }),
          stub: options.stub !== undefined,
          ...(options.stub && {
            stubReplies:
              options.stub instanceof WorkflowStubs
                ? options.stub.raw
                : options.stub,
          }),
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
    await requireRetainedRun(journal.dir);
    if (observed.seq !== history.at(-1)?.seq)
      throw Error("Workflow epoch changed before admission.");
    const callerPermissions = m.settings.permissionMode === "caller";
    const actual = callerPermissions ? authorizedCaller(m, flags) : undefined;
    const caller = continuationCaller(m, actual);
    const last = history[history.length - 1];
    const repaired = await repairTerminal(m, last, history);
    if (repaired) return repaired;
    const interrupted = await interruptedEpoch(m, last);
    const program = await continuedProgram(m, history, interrupted);
    const restore = new WorkflowReplay(m, history);
    checkRemainingBudget(m, program, restore, interrupted);
    await restore.prepare(interrupted, actual);
    const trees = m.settings.worktree
      ? await WorkflowTrees.reopen(journal)
      : undefined;
    if (trees) await trees.checkPending(restore.pending);
    const options: Options = {
      cwd: trees?.checkout.cwd ?? m.cwd,
      trees,
      worktree: !!trees,
      edits: m.settings.edits === true,
      callerPermissions,
      caller,
      stub: m.settings.stub ? fields(m.settings.stubReplies) : undefined,
      replay: restore,
    };
    return continueChecked(journal, history, program, options);
  });
}

async function continueChecked(
  journal: WorkflowJournal,
  history: WorkflowEvent[],
  program: Program,
  options: Options,
) {
  try {
    if (!options.stub)
      options.modes = await prepareWorkflowModes(program, options);
  } catch (error) {
    if (
      !(error instanceof DispatchError) ||
      error.failure.code !== "mode_unavailable"
    )
      throw error;
    return {
      runId: journal.manifest.runId,
      status: "failed",
      output: null,
      error: error.message,
      failure: error.failure,
      totals: journal.manifest.totals,
      steps: projection(history).steps,
      journal: journal.dir,
      problems: error instanceof WorkflowPreflightFailure ? error.problems : [],
    };
  }
  await openNextEpoch(journal, history);
  console.error(`${journal.manifest.runId} continued`);
  return finalize(journal, program, options);
}

async function requireRetainedRun(dir: string) {
  const checkpoint = await lstat(join(dir, "pruning.json")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (checkpoint)
    throw Error("Workflow prune is incomplete; retry sessions prune --apply.");
}

function checkRemainingBudget(
  m: Manifest,
  program: Program,
  restore: WorkflowReplay,
  interrupted: boolean,
) {
  if (m.totals.ms >= program.result.limits.runTimeout * 1000)
    throw Error("Workflow reached runTimeout.");
  if (
    restore.executions > 10000 ||
    (!interrupted && restore.executions === 10000)
  )
    throw Error("Workflow reached maxExecutions.");
}

async function repairTerminal(
  m: Manifest,
  last: WorkflowEvent,
  history: WorkflowEvent[],
) {
  const terminal = terminalResult(m, history);
  if (
    !terminal ||
    (await alreadyPublished(await readManifest(m.runId), last, terminal))
  )
    return;
  await publishTerminal(m, last, terminal);
  return terminal.status === "completed" ? terminal : undefined;
}

async function openNextEpoch(
  journal: WorkflowJournal,
  history: WorkflowEvent[],
) {
  const m = journal.manifest;
  const last = history[history.length - 1];
  if (last.type !== "run_finished")
    await commitOutcome(journal, {
      status: "interrupted",
      error: "Workflow engine stopped before recording its outcome.",
      totals: m.totals,
    });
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
}

async function interruptedEpoch(m: Manifest, last: WorkflowEvent) {
  const terminal = last.type === "run_finished";
  if (terminal && last.data.status !== "interrupted") return false;
  const published = await readManifest(m.runId);
  const state = await ownerState(published.owner);
  if (
    published.epoch !== last.epoch ||
    state === "unknown" ||
    (!terminal && state !== "dead")
  )
    throw Error(
      `Cannot recover ${m.runId} epoch ${last.epoch}: owner ${state}.`,
    );
  return true;
}

async function continuedProgram(
  m: Manifest,
  history: WorkflowEvent[],
  interrupted: boolean,
) {
  const last = history.at(-1);
  if (
    !last ||
    (!interrupted &&
      (last.type !== "run_finished" || last.data.status !== "failed"))
  )
    throw Error("Only a durably failed workflow can continue.");
  if (
    m.settings.stub &&
    !isRecord(m.settings.stubReplies) &&
    !Object.keys(m.workflow.steps ?? {}).every((path) =>
      history.some(
        (e) =>
          e.path === path &&
          e.type === "step_finished" &&
          ["completed", "skipped"].includes(String(e.data.status)),
      ),
    )
  )
    throw Error(
      "Cannot recover incomplete stub run without its saved replies.",
    );
  const { error } = last.data;
  if (typeof error === "object" && error && "limit" in error)
    throw Error(`Workflow limit reached: ${JSON.stringify(error)}`);
  const program = await restoreDefinition(m);
  if (!program.result.ok) throw Error(JSON.stringify(program.result.problems));
  program.inputs = m.inputs;
  for (const [name, value] of Object.entries(m.limits)) {
    if (!Number.isSafeInteger(value) || typeof value !== "number")
      throw Error("Invalid saved limit.");
    program.result.limits[name] = value;
  }
  return program;
}

function restoreDefinition(m: Manifest) {
  return validateWorkflow(JSON.stringify(m.workflow), m.cwd, [], false, {
    saved: m.resolvedSettings,
    planAtRun: true,
    worktree: m.settings.worktree === true,
    writes: m.settings.edits === true || m.settings.permissionMode === "caller",
  });
}

function continuationCaller(
  m: Manifest,
  actual?: ReturnType<typeof authorizedCaller>,
) {
  if (actual) {
    return actual.source === "provided" ? actual : undefined;
  }
  return m.caller.source === "unknown" ? undefined : m.caller;
}
