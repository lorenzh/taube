import type {
  RunSummary,
  WorkflowCheckout,
  WorkflowNode,
  WorkflowPublicEvent,
} from "./contract.ts";
import {
  findSessionByRequestId,
  listSessions,
  ownerState,
} from "./sessions.ts";
import { verifiedCreator, type WorktreeClaim } from "./workflow-claims.ts";
import { fields } from "./workflow-format.ts";
import type { Manifest, WorkflowEvent } from "./workflow-journal.ts";
import { WorkflowNodes } from "./workflow-nodes.ts";
import {
  describe,
  failure,
  limitName,
  nodeStatus,
  number,
  publicEvent,
  status,
  totals,
} from "./workflow-public-event.ts";
import { verifyCheckout } from "./worktree.ts";

function effectiveLimits(saved: Manifest["limits"] | undefined) {
  const limits: Pick<
    RunSummary,
    "maxDispatches" | "runTimeout" | "concurrency"
  > = {};
  for (const key of ["maxDispatches", "runTimeout", "concurrency"] as const) {
    const value = saved?.[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
      limits[key] = value;
  }
  return limits;
}

function initial(m: Manifest): RunSummary {
  const { runId, ownerDispatcher, startedAt } = m;
  const { host, conversationId, source } = m.caller;
  const caller =
    source === "unknown"
      ? { source, host: null, conversationId: null }
      : { host, conversationId, source };
  const limits = effectiveLimits(m.limits);
  return {
    runId,
    dispatcher: runId,
    ownerDispatcher,
    caller,
    startedAt,
    workflow: {
      name: typeof m.settings.name === "string" ? m.settings.name : null,
      file: typeof m.settings.file === "string" ? m.settings.file : null,
    },
    summaryVersion: 1,
    ...limits,
    ...(typeof m.cwd === "string" && { cwd: m.cwd }),
    stub: m.settings.stub === true,
    status: "running",
    finishedAt: null,
    totals: totals({}),
    current: null,
    limit: null,
    error: null,
    worktree: null,
  };
}
async function runCheckout(e: WorkflowEvent): Promise<WorkflowCheckout | null> {
  const { path, base, branch } = e.data;
  if (
    typeof path !== "string" ||
    typeof base !== "string" ||
    typeof branch !== "string" ||
    fields(e.data.owner).runId !== e.runId ||
    fields(e.data.owner).kind !== "run"
  )
    return null;
  try {
    await verifyCheckout(path, {
      path,
      base,
      branch,
      owner: { kind: "run", runId: e.runId },
    });
    return { path, branch };
  } catch {
    return null;
  }
}
function readClaim(e: WorkflowEvent): WorktreeClaim | undefined {
  const { runId, step, requestId, path, branch, base, relativeCwd } = e.data;
  if (
    runId !== e.runId ||
    typeof step !== "string" ||
    step !== e.path ||
    typeof requestId !== "string" ||
    typeof path !== "string" ||
    typeof branch !== "string" ||
    typeof base !== "string" ||
    typeof relativeCwd !== "string"
  )
    return;
  return { runId, step, requestId, path, branch, base, relativeCwd };
}
async function elementCheckout(
  claim: WorktreeClaim | undefined,
  e: WorkflowEvent,
) {
  if (
    !claim ||
    claim.requestId !== e.data.requestId ||
    typeof e.data.creatorSessionId !== "string"
  )
    return null;
  if (!Object.entries(claim).every(([k, v]) => e.data[k] === v)) return null;
  const creator = findSessionByRequestId(
    await listSessions(),
    claim.requestId,
    e.runId,
  );
  try {
    if ((await verifiedCreator(claim, creator)) === e.data.creatorSessionId)
      return { path: claim.path, branch: claim.branch };
  } catch {
    /* A missing or changed checkout has no verified public mapping. */
  }
  return null;
}
export class RunProjection {
  manifest: Manifest;
  summary: RunSummary;
  tree = new WorkflowNodes();
  claims = new Map<string, WorktreeClaim>();
  active = new Set<string>();
  rounds = new Map<string, { n: number; max: number }>();
  spreads = new Map<string, { done: number; total: number }>();
  failureCode: string | null = null;
  failurePath: string | null = null;
  detail: boolean;
  private epochStart: string;
  private harnesses = new Set<string>();
  constructor(m: Manifest, detail: boolean) {
    this.manifest = m;
    this.epochStart = m.startedAt;
    this.summary = initial(m);
    this.detail = detail;
    if (detail) this.tree.definitions(fields(m.workflow.steps));
  }
  fork(manifest: Manifest): RunProjection {
    const next = new RunProjection(manifest, false);
    next.detail = this.detail;
    next.summary = structuredClone(this.summary);
    // Clone roots and the index together so both refer to the same copied nodes.
    next.tree = Object.assign(new WorkflowNodes(), structuredClone(this.tree));
    next.claims = new Map(this.claims);
    next.active = new Set(this.active);
    next.rounds = structuredClone(this.rounds);
    next.spreads = structuredClone(this.spreads);
    next.failureCode = this.failureCode;
    next.failurePath = this.failurePath;
    next.epochStart = this.epochStart;
    next.harnesses = new Set(this.harnesses);
    return next;
  }
  async apply(e: WorkflowEvent): Promise<WorkflowPublicEvent | undefined> {
    this.summary.journalEpoch = e.epoch;
    if (e.type === "run_continued") {
      this.epochStart = e.at;
      this.continued();
    }
    this.progress(e);
    this.outcome(e);
    const checkout = await this.checkout(e);
    if (!this.detail) return;
    const node = e.path
      ? (this.tree.nodes.get(e.path) ?? this.executionNode(e, e.path))
      : undefined;
    if (node) this.updateNode(node, e, checkout);
    const nodes =
      e.type === "structure_checked" && e.path
        ? this.tree.definitions(fields(e.data.steps), e.path, "/")
        : [];
    return publicEvent(e, {
      inputs: this.manifest.inputs,
      nodes,
      worktree: checkout,
    });
  }
  executionNode(e: WorkflowEvent, path: string) {
    if (
      [
        "step_started",
        "spread_element_started",
        "structure_checked",
        "worktree_claimed",
      ].includes(e.type)
    )
      return this.tree.execution(path);
  }
  continued() {
    this.active.clear();
    this.rounds.clear();
    this.spreads.clear();
    this.summary.status = "running";
    this.summary.finishedAt = null;
    this.summary.error = null;
    this.summary.limit = null;
    this.failureCode = null;
    this.failurePath = null;
  }
  async checkout(e: WorkflowEvent) {
    if (e.type === "run_worktree") {
      this.summary.worktree = await runCheckout(e);
      return this.summary.worktree;
    }
    if (!this.detail || !e.path) return null;
    if (e.type === "worktree_claimed") {
      this.claims.delete(e.path);
      const claim = readClaim(e);
      if (claim) this.claims.set(e.path, claim);
    }
    if (e.type === "worktree_bound")
      return elementCheckout(this.claims.get(e.path), e);
    return null;
  }
  updateNode(
    node: WorkflowNode,
    e: WorkflowEvent,
    checkout: WorkflowCheckout | null,
  ) {
    switch (e.type) {
      case "step_started":
        node.status = "running";
        break;
      case "step_finished":
        node.status = nodeStatus(e.data.status);
        node.valueBytes = describe(e.data.value)?.bytes ?? null;
        break;
      case "spread_started":
        node.itemCount = number(e.data.total);
        break;
      case "worktree_claimed":
      case "worktree_bound":
        node.worktree = checkout;
        break;
    }
  }
  progress({ path, type, data }: WorkflowEvent) {
    if (!path) return;
    switch (type) {
      case "step_started":
        this.active.add(path);
        break;
      case "step_finished":
        this.active.delete(path);
        break;
      case "round_started":
        this.rounds.set(path, { n: number(data.round), max: number(data.max) });
        break;
      case "round_finished":
        this.rounds.delete(path);
        break;
      case "spread_started":
        this.spreads.set(path, { done: 0, total: number(data.total) });
        break;
      case "spread_joined":
        this.spreads.delete(path);
        break;
      case "spread_element_finished": {
        const spread = this.spreads.get(path.replace(/\[\d+\]$/, ""));
        if (spread) spread.done = number(data.done);
      }
    }
  }
  outcome({ path, type, data, at }: WorkflowEvent) {
    const run = this.summary;
    switch (type) {
      case "dispatch_started":
        run.totals.dispatches++;
        if (data.retry) run.totals.retries++;
        else if (data.correction) run.totals.schemaRetries++;
        break;
      case "dispatch_finished":
        if (typeof data.harness === "string" && data.harness.length)
          this.harnesses.add(data.harness);
        this.failureCode = failure(data.failure);
        break;
      case "step_finished":
        if (data.status === "failed") this.failurePath ??= path;
        break;
      case "limit_reached":
        run.limit = limitName(data.limit);
        this.failurePath = typeof data.path === "string" ? data.path : path;
        break;
      case "run_finished":
        this.finish(data, at);
    }
  }
  finish(data: WorkflowEvent["data"], at: string) {
    const run = this.summary;
    run.status = status(data.status);
    run.finishedAt = at;
    run.totals = totals(fields(data.totals));
    if (run.status === "failed" || data.error)
      run.error = {
        path: this.failurePath,
        code: run.limit
          ? "limit_reached"
          : (this.failureCode ?? "workflow_failed"),
        message: run.limit
          ? "Workflow limit reached."
          : "Workflow did not complete.",
      };
  }
  async sample(manifest = this.manifest) {
    const run = structuredClone(this.summary);
    run.observedHarnesses = [...this.harnesses];
    if (
      run.status === "running" &&
      run.journalEpoch === manifest.epoch &&
      (await ownerState(manifest.owner)) === "dead"
    )
      run.status = "interrupted";
    if (run.status === "running") {
      run.totals.ms += Math.max(0, Date.now() - Date.parse(this.epochStart));
      const path = [...this.active].at(-1);
      if (path)
        run.current = {
          path,
          round: enclosing(this.rounds, path),
          spread: enclosing(this.spreads, path),
        };
    }
    return run;
  }
}
function enclosing<T>(map: Map<string, T>, path: string) {
  for (const [key, value] of [...map].reverse())
    if (
      path === key ||
      path.startsWith(`${key}#`) ||
      path.startsWith(`${key}[`)
    )
      return value;
  return null;
}
