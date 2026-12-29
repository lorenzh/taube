import { randomUUID } from "node:crypto";
import { lstat, rm, stat } from "node:fs/promises";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import {
  setTimeout as delay,
  setImmediate as immediate,
} from "node:timers/promises";
import {
  type AgentCapabilities,
  type AnyMessage,
  type ContentBlock,
  client,
  ndJsonStream,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type StopReason,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import {
  adapterOutput,
  shutdownGrace,
  spawnAdapter,
  stopAdapter,
} from "./acp-process.ts";
import {
  type Adapter,
  PathInitializationError,
  resolveAdapter,
} from "./adapter.ts";
import { editModeId, mappedAdapter } from "./adapter-mode.ts";
import { showUpdateHint, startUpdate } from "./adapter-update.ts";
import { recordAuth } from "./auth-state.ts";
import { adapterCallerBaseline } from "./caller.ts";
import {
  CallerPermissions,
  journalSubject,
  permissionAction,
} from "./caller-permissions.ts";
import { receiverHomeId, verifyReceiverHome } from "./config/receiver-home.ts";
import type {
  DispatchFailure,
  PermissionEvent,
  ResultFileOutcome,
  Selection,
  SessionRecord,
  Worktree,
} from "./contract.ts";
import {
  type AcpRegistrationProfile,
  type DirectOptions,
  GenericAcpClient,
  sessionConfiguration,
  verifySelection,
} from "./direct-session.ts";
import { callerMcp, readMcpRequest } from "./dispatch/caller-mcp.ts";
import {
  qualifiedBriefReason,
  qualifiedCallerTools,
  qualifiedQuestionBudget,
} from "./dispatch/caller-profile.ts";
import { CallerTools } from "./dispatch/caller-tools.ts";
import {
  authorizeRequestStart,
  finishInterruptedRetirement,
  ignoredLauncherNotice,
  type RegistrationReceipt,
  type RequestRegistration,
  readRequestRegistration,
  registrationReceipt,
  removeUnclaimedReservation,
  replayableRequest,
  requestRegistration,
  saveRequestRegistration,
  startUncertain,
  unclaimedReservation,
  withRequestRegistration,
} from "./dispatch/request-receipt.ts";
import {
  assertRouteOpen,
  proveUnclaimedOwner,
} from "./dispatch/route-release.ts";
import { isHostName, readConfig } from "./dispatch-defaults.ts";
import {
  DispatchError,
  gitMissingDiagnostic,
  isWorktreeFailure,
  requestConflict,
} from "./dispatch-error.ts";
import { EarlyBuffer } from "./early-buffer.ts";
import {
  FinalResponseCapture,
  isSubagentChunk,
  messageKey,
} from "./final-response.ts";
import { registerMember } from "./groups.ts";
import { taubeHome } from "./home.ts";
import { registration, withAdapterStateLock } from "./install.ts";
import {
  InterruptControl,
  InterruptTimeout,
  interruptEntry,
  interruptedBy,
  interruptNoteText,
  notRunning,
  type Reservation,
} from "./interrupt.ts";
import { PermissionTools } from "./permission.ts";
import { openPermissionChannel } from "./permission-channel.ts";
import { readPrompt } from "./prompt.ts";
import { agentInfoHasQuirk, targetTaubeFields } from "./registry-overlay.ts";
import {
  noResultFile,
  resultFileFailure,
  writeResultFile,
} from "./result-file.ts";
import {
  type FollowUp,
  type InterruptRequest,
  openSessionChannel,
  questionEndpointPath,
  removeSessionEndpoint,
} from "./session-channel.ts";
import {
  enterQueue,
  QueueTimeout,
  removeUnstartedTickets,
  sessionLimits,
} from "./session-queue.ts";
import { sameAnswerActor } from "./sessions/answer-submission.ts";
import { saveBrief } from "./sessions/brief-store.ts";
import {
  currentOwner,
  initialSelection,
  isActive,
  ownerIsDead,
  ownerState,
  startSession,
} from "./sessions.ts";
import { errorMessage } from "./shared/errors.ts";
import { exitCodes } from "./shared/exit-codes.ts";
import { isRecord } from "./shared/record.ts";
import type { Target } from "./targets.ts";
import { readLatestTurnText } from "./turn-history.ts";
import { openTurnJournal } from "./turn-journal.ts";
import {
  type CheckedMode,
  modeFailure,
  modeProblem,
  sameLauncher,
  supportsMode,
} from "./workflow/modes.ts";
import { acknowledgePreparation } from "./workflow/preparation.ts";
import {
  createWorktree,
  freshWorktree,
  mainRoot,
  ownsWorktree,
  planRemoteWorktree,
  planWorktree,
  verifyCheckout,
  withCwdAdmission,
  withWorktreeLock,
} from "./worktree.ts";
import { deliverResult, pendingDelivery } from "./worktrees/delivery.ts";
import {
  checkoutStore,
  recoverCheckout,
} from "./worktrees/recover-checkout.ts";
import { finishClaim, verifyClaim } from "./worktrees/repository-owner.ts";
import {
  createManaged,
  type Preparation,
  rollbackPreparation,
} from "./worktrees/repository-registration.ts";

type SessionHandle = Awaited<ReturnType<typeof startSession>>;
type TurnJournal = Awaited<ReturnType<typeof openTurnJournal>>;
type Outcome = {
  status: "completed" | "failed" | "interrupted";
  exitCode: number;
  error: string | null;
  failure?: DispatchFailure;
  fix?: ReturnType<typeof gitMissingDiagnostic>["fix"];
};

import {
  type Observation,
  permissionDecision,
  permissionRequest,
} from "./turn-events.ts";

class FollowUpQueue {
  compactAvailable = false;
  private change = Promise.withResolvers<void>();
  private pending:
    | {
        request: FollowUp;
        messageId: string;
        queuedAt: string;
        ready: Promise<void>;
      }[]
    | null = [];

  private reservedAnswer?: string;

  reserveAnswer(id: string) {
    if (!this.pending || this.reservedAnswer) return false;
    this.reservedAnswer = id;
    return true;
  }

  releaseAnswer(id: string) {
    if (this.reservedAnswer === id) this.reservedAnswer = undefined;
  }

  async accept(
    request: FollowUp,
    messageId: string,
    journal: TurnJournal,
    commit?: (queuedAt: string) => Promise<void>,
  ) {
    if (!this.pending) return false;
    const answerId = request.type === "message" && request.answersQuestionId;
    if (answerId && this.reservedAnswer !== answerId) return false;
    if (
      !answerId &&
      this.pending.filter(
        ({ request }) =>
          request.type !== "message" || !request.answersQuestionId,
      ).length >= 16
    )
      return false;
    if (request.type === "compact" && !this.compactAvailable)
      return "unsupported" as const;
    // Reserve the slot before yielding. Concurrent sends keep their arrival
    // order even when their journal writes share a flush.
    const queuedAt = new Date().toISOString();
    const ready =
      commit?.(queuedAt) ??
      journal.queue(
        messageId,
        answerId ? "Caller answer" : followUpText(request),
        queuedAt,
        request.type === "message" ? request.answersQuestionId : undefined,
      );
    this.pending.push({ request, messageId, ready, queuedAt });
    this.change.resolve();
    this.change = Promise.withResolvers<void>();
    await ready;
    return true;
  }

  get closed() {
    return this.pending === null;
  }

  changed() {
    return this.change.promise;
  }

  next() {
    return this.pending?.shift();
  }

  ids() {
    return this.pending?.map((item) => item.messageId) ?? [];
  }

  // Removes the listed messages that still wait in the queue.
  remove(ids: string[]) {
    const removed = this.pending?.filter((item) =>
      ids.includes(item.messageId),
    );
    if (this.pending)
      this.pending = this.pending.filter(
        (item) => !ids.includes(item.messageId),
      );
    return removed ?? [];
  }

  // Closes the queue and returns the messages that never ran.
  drain() {
    const remaining = this.pending ?? [];
    this.pending = null;
    return remaining;
  }

  close() {
    this.pending = null;
    this.change.resolve();
  }
}

function actorLabel({ dispatcher, caller }: InterruptRequest["actor"]) {
  if (dispatcher !== null) return dispatcher;
  return caller
    ? `${caller.host}:${caller.conversationId}`
    : "an unidentified dispatcher";
}

function signalOutcome(signal: NodeJS.Signals): Outcome {
  return {
    status: "interrupted",
    exitCode: 128 + constants.signals[signal],
    error: `interrupted (${signal})`,
  };
}

async function rememberAuth(
  target: Target,
  authenticated: boolean,
  checkedAt: string,
) {
  try {
    await recordAuth(
      target.id,
      authenticated ? "authenticated" : "unauthenticated",
      "dispatch",
      { registryId: target.registryId, checkedAt },
    );
  } catch (error) {
    console.error(
      "taube: could not update auth cache:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

type OnRegistered = (receipt: RegistrationReceipt) => Promise<void>;
type Queue = Awaited<ReturnType<typeof enterQueue>>;
type Limits = Awaited<ReturnType<typeof sessionLimits>>;
type WorktreePlan = Awaited<ReturnType<typeof planWorktree>>;

// State of one dispatch that its steps and the follow-up channel share.
type Dispatch = {
  target: Target;
  options: DirectOptions;
  preparePrompt: boolean;
  onRegistered?: OnRegistered;
  controller: AbortController;
  requestedStop: Error;
  delivering?: boolean;
  ownerLost: Outcome;
  followUps: FollowUpQueue;
  interrupts: InterruptControl;
  journalReady: PromiseWithResolvers<TurnJournal | undefined>;
  selection: Selection;
  permissions?: CallerPermissions;
  chunks?: string[];
  answer?: CallerTools["acceptManual"];
  channel?: Awaited<ReturnType<typeof openSessionChannel>>;
  questionChannel?: Awaited<ReturnType<typeof openSessionChannel>>;
  permissionChannel?: Awaited<ReturnType<typeof openPermissionChannel>>;
  record?: SessionHandle;
  journal?: TurnJournal;
  resumeLock?: { close(): void };
  queue?: Queue;
  admitted: boolean;
  registered: boolean;
  requestRegistration?: RequestRegistration;
  preparation?: Preparation;
};

// Where and how the dispatch registers its session.
type Placement = {
  id: string;
  cwd: string;
  originalCwd: string;
  plan?: WorktreePlan;
  remotePlan?: Preparation;
  tree?: Worktree;
  limits: Limits;
};

function failureOutcome(error: unknown): Outcome {
  return {
    status: "failed",
    exitCode: exitCodes.failure,
    failure:
      error instanceof QueueTimeout
        ? { code: "queue_timeout" }
        : error instanceof DispatchError
          ? error.failure
          : undefined,
    error: errorMessage(error) || "Dispatch failed.",
  };
}

type SessionRequest = Parameters<Parameters<typeof openSessionChannel>[1]>[0];

async function acceptInterrupt(
  run: Dispatch,
  request: InterruptRequest,
  messageId: string,
) {
  const writer = await run.journalReady.promise;
  if (
    !writer ||
    run.controller.signal.aborted ||
    run.followUps.closed ||
    (run.queue && !run.admitted)
  )
    return notRunning();
  return run.interrupts.accept(request, messageId, () =>
    run.followUps.accept(
      { type: "message", text: request.text },
      messageId,
      writer,
    ),
  );
}

function acceptsAnswer({ options }: Dispatch, actor: unknown) {
  const caller = options.caller;
  if (!caller) return false;
  return sameAnswerActor(
    {
      host: caller.host,
      conversationId: caller.conversationId,
      dispatcher: options.dispatcher ?? null,
    },
    actor,
  );
}

async function acceptFollowUp(
  run: Dispatch,
  request: SessionRequest,
  messageId: string,
) {
  if (
    run.delivering &&
    request.type === "stop" &&
    !run.controller.signal.aborted
  ) {
    run.controller.abort(run.requestedStop);
    return true;
  }
  if (request.type === "interrupt")
    return acceptInterrupt(run, request, messageId);
  const writer = await run.journalReady.promise;
  if (!writer || run.controller.signal.aborted || run.followUps.closed)
    return false;
  if (request.type === "stop") {
    run.followUps.close();
    run.controller.abort(run.requestedStop);
    return true;
  }
  if (run.queue && !run.admitted) return false;
  if (request.type === "answer") return false;
  return run.followUps.accept(request, messageId, writer);
}

async function openFollowUps(run: Dispatch, id: string) {
  try {
    run.channel = await openSessionChannel(id, (request, messageId) =>
      acceptFollowUp(run, request, messageId),
    );
  } catch {
    // The ACP connection can still serve the initial prompt without local IPC.
    console.error(
      "taube: local IPC unavailable. This dispatch cannot accept follow-up messages.",
    );
  }
  if (process.env.TAUBE_TEST_CALLER_TOOLS === "1")
    await openQuestionEndpoint(run, id);
}

async function openQuestionEndpoint(run: Dispatch, id: string) {
  if (!run.options.caller || run.questionChannel) return;
  try {
    run.questionChannel = await openSessionChannel(
      id,
      (request, messageId) => {
        if (request.type !== "answer" || !acceptsAnswer(run, request.actor))
          return { answerRejection: "forbidden" };
        if (run.controller.signal.aborted || run.followUps.closed)
          return { answerRejection: "not_pending" };
        return (
          run.answer?.(request, messageId) ?? { answerRejection: "not_pending" }
        );
      },
      questionEndpointPath(id),
      true,
    );
  } catch (error) {
    console.error(
      "taube: could not open the question channel:",
      errorMessage(error),
    );
  }
}

async function lockResume(run: Dispatch, { cwd, tree }: Placement) {
  const { target, options } = run;
  const { resume } = options;
  if (!resume) return;
  if (tree && !(await ownsWorktree(tree, true)))
    throw new Error(
      `Worktree ${tree.path} of session ${resume.sourceId} no longer exists.`,
    );
  const { acquireResume } = await import("./session-resume.ts");
  run.resumeLock = await acquireResume(
    target.registryId ?? target.id,
    cwd,
    options.dispatcher ?? null,
    resume,
  );
}

async function checkoutTarget(
  run: Dispatch,
  placement: Placement,
  recorded?: SessionRecord["launcher"],
): Promise<Target> {
  const { target, options } = run;
  if (!options.repository && !options.verifiedTransfer) return target;
  if (options.allowProjectLauncher === true)
    return { ...target, projectLauncher: "allow" };
  if (recorded?.source === "worktree-override")
    throw new Error(
      "Cannot recover a project launcher without --allow-project-launcher.",
    );
  // A checkout can supply a symlink, device or very large file. Never open
  // the project configuration merely to decide whether to report ignoring it.
  if (
    !recorded &&
    (await lstat(join(placement.originalCwd, ".acpxrc.json")).catch(
      () => undefined,
    ))
  ) {
    if (placement.tree) placement.tree.notes = ["project_launcher_ignored"];
    if (!run.onRegistered) console.error(ignoredLauncherNotice);
  }
  return { ...target, projectLauncher: "ignore" };
}

async function dispatchAdapter(
  run: Dispatch,
  placement: Placement,
  recorded = run.options.resume?.launcher,
) {
  const { options, controller } = run;
  const { originalCwd } = placement;
  const target = await checkoutTarget(run, placement, recorded);
  if (options.installedOnly)
    return localDispatchAdapter(target, options, originalCwd, recorded);
  const current =
    target.registryId && !options.resume
      ? await registration(target.registryId)
      : undefined;
  return resolveAdapter(
    current ? { ...target, installation: current.installation } : target,
    originalCwd,
    {
      signal: controller.signal,
      recorded,
      // Registry dispatch already owns the adapter state lock here.
      lock: target.registryId ? (_id, operation) => operation() : undefined,
    },
  );
}

async function localDispatchAdapter(
  target: Target,
  options: DirectOptions,
  originalCwd: string,
  // A reclaim resolves the launcher recorded on the session, not the one a
  // resume carries, so the caller decides which launcher counts as recorded.
  recorded = options.resume?.launcher,
) {
  const { installedAdapter, installedTarget } = await import(
    "./installed-target.ts"
  );
  const expected = process.env.TAUBE_WORKFLOW_MODE;
  delete process.env.TAUBE_WORKFLOW_MODE;
  if (
    options.workflow &&
    process.env.TAUBE_WORKFLOW_ATTEMPT_OWNER ===
      `${options.dispatcher}/${options.requestId}`
  ) {
    if (!expected)
      throw modeFailure(
        `No checked launcher for workflow step ${options.workflow.step} on ${target.id}.`,
      );
    const checked: CheckedMode = JSON.parse(expected);
    checkWorkflowMode(target, options, checked);
    try {
      return await installedAdapter(target, originalCwd, checked.launcher);
    } catch (error) {
      throw workflowModeError(options, checked, errorMessage(error));
    }
  }
  const current = recorded
    ? target
    : await installedTarget(
        target.typedId ?? target.id,
        originalCwd,
        target.projectLauncher !== "ignore",
      );
  return installedAdapter(
    { ...current, projectLauncher: target.projectLauncher },
    originalCwd,
    recorded,
    options.resume?.sourceTargetId,
  );
}

function workflowModeError(
  options: DirectOptions,
  checked: CheckedMode,
  detail: string,
) {
  return modeFailure(
    modeProblem(
      options.workflow?.step ?? "workflow",
      checked.target,
      { ...checked, source: checked.launcher.source },
      detail,
    ),
  );
}

function checkWorkflowMode(
  target: Target,
  options: DirectOptions,
  checked: CheckedMode,
) {
  const { resume } = options;
  const matches = resume
    ? resume.acpSessionId === checked.native &&
      sameLauncher(checked, resume.launcher, resume.sourceTargetId)
    : (target.typedId ?? target.id) === checked.target &&
      target.registryId === checked.registryId;
  if (!matches)
    throw workflowModeError(
      options,
      checked,
      `launcher identity changed (recorded provenance: ${resume?.launcher?.source ?? "unresolved"})`,
    );
  if (
    options.acceptEdits !== checked.edits ||
    options.permissionMode !==
      (checked.callerPermissions ? "caller" : "deny") ||
    options.allowances?.length ||
    !supportsMode(checked, checked)
  )
    throw workflowModeError(
      options,
      checked,
      "checked permissions or mode no longer match dispatch",
    );
}

// A legacy record can gain a normalized targetId when resumed. Keep that
// migration independent of the identity available for its recorded launcher.
function recordedLauncher(
  options: DirectOptions,
  adapter: Adapter,
  target: Target,
) {
  const { resume } = options;
  if (resume?.launcher && options.workflow) return resume.launcher;
  if (resume?.launcher && resume.sourceTargetId !== target.registryId)
    return { ...adapter.launcher, registryId: resume.sourceTargetId ?? null };
  return adapter.launcher;
}

async function publishSession(
  run: Dispatch,
  { id, cwd, tree, limits }: Placement,
  adapter?: Adapter,
  reclaim?: SessionRecord,
) {
  const {
    target,
    options,
    controller,
    ownerLost,
    selection,
    requestRegistration,
  } = run;
  const handle = await startSession(
    target.id,
    cwd,
    options.dispatcher ?? null,
    id,
    {
      workflow: options.workflow,
      group: options.group,
      queued: !!limits,
      setup: options.setup
        ? {
            profile: options.setup,
            status: "pending",
            exitCode: null,
            durationMs: 0,
            errorCode: null,
          }
        : options.resume?.setup,
      worktree: tree,
      launcher: adapter && recordedLauncher(options, adapter, target),
      requestRegistration,
      reclaim,
      targetId:
        options.workflow && options.resume
          ? options.resume.sourceTargetId
          : target.registryId,
      requestId: options.requestId,
      requestIdScope: options.requestIdScope,
      resumedFromSessionId: options.resume?.sourceId,
      permissionMode: options.permissionMode,
      mcpServers: options.mcpServers,
      allowances: options.allowances,
      dispatchDefaults: options.dispatchDefaults,
      interruptNote: options.interruptNote,
      requestedMode: options.mode,
      acceptEdits: options.acceptEdits,
      selection,
      caller: options.caller,
      origin: options.origin,
      dispatcherCwd: options.dispatcherCwd,
      dispatcherProject: options.dispatcherProject,
      onFenced: () => controller.abort(ownerLost),
    },
  );
  if (requestRegistration) {
    run.record = handle;
    await saveRequestRegistration(options, requestRegistration);
  }
  return handle;
}

function resolveEditMode({ target, options }: Dispatch, adapter: Adapter) {
  if (options.acceptEdits === undefined) return;
  const { resume } = options;
  const eligible = resume
    ? mappedAdapter(resume.sourceTargetId, resume.launcher?.source)
    : mappedAdapter(target.registryId, adapter.launcher.source);
  options.mode = editModeId(eligible, options.acceptEdits);
  if (options.dispatchDefaults) {
    options.dispatchDefaults.values.sessionMode = options.mode ?? null;
    options.dispatchDefaults.values.mode = options.mode ?? null;
    options.dispatchDefaults.sources.sessionMode = "cli";
    options.dispatchDefaults.sources.mode = "cli";
  }
}

async function markCheckoutStarted(
  options: DirectOptions,
  registration?: RequestRegistration,
) {
  if (!registration) return;
  registration.checkoutStarted = true;
  await saveRequestRegistration(options, registration);
}

async function prepareRemote(
  run: Dispatch,
  placement: Placement,
  plan: Preparation,
) {
  const handle = await publishSession(run, placement);
  run.record = handle;
  await markCheckoutStarted(run.options, run.requestRegistration);
  await createManaged(plan);
  const adapter = await dispatchAdapter(run, placement);
  run.controller.signal.throwIfAborted();
  resolveEditMode(run, adapter);
  await handle.configureLauncher(
    recordedLauncher(run.options, adapter, run.target),
    run.options.mode,
    run.options.dispatchDefaults,
  );
  return { adapter, handle };
}

async function prepare(run: Dispatch, placement: Placement) {
  const { options, controller } = run;
  const opening = process.env.TAUBE_WORKFLOW_CLAIM;
  delete process.env.TAUBE_WORKFLOW_CLAIM;
  if (opening && placement.plan) {
    const claim = JSON.parse(opening);
    if (
      claim.runId !== options.dispatcher ||
      claim.requestId !== options.requestId
    )
      throw Error("Workflow opening identity changed.");
    const { verifyOpening } = await import("./workflow-claims.ts");
    verifyOpening(claim, placement.plan.tree, placement.cwd);
  }
  const expectation = process.env.TAUBE_WORKFLOW_CHECKOUT;
  delete process.env.TAUBE_WORKFLOW_CHECKOUT;
  if (
    expectation &&
    process.env.TAUBE_WORKFLOW_ATTEMPT_OWNER ===
      `${options.dispatcher}/${options.requestId}`
  )
    await verifyCheckout(placement.cwd, JSON.parse(expectation));
  await lockResume(run, placement);
  const adapter = await dispatchAdapter(run, placement);
  controller.signal.throwIfAborted();
  resolveEditMode(run, adapter);
  const publish = () => publishSession(run, placement, adapter);
  const handle =
    options.memberId && options.group
      ? await registerMember(options.group, options.dispatcher ?? null, publish)
      : await publish();
  run.record = handle;
  const { plan } = placement;
  if (plan) {
    await markCheckoutStarted(options, run.requestRegistration);
    await createWorktree(plan.tree, plan.common);
  }
  return { adapter, handle };
}

async function registerInCheckout(run: Dispatch, placement: Placement) {
  const { tree, plan } = placement;
  if (plan)
    return withCwdAdmission(mainRoot(plan.tree), () =>
      withWorktreeLock(plan.tree.path, () => prepare(run, placement)),
    );
  try {
    return await withCwdAdmission(
      placement.cwd,
      (cwd) => {
        placement.cwd = cwd;
        return prepare(run, placement);
      },
      tree?.path,
    );
  } catch (error) {
    if (
      tree &&
      run.options.resume &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      throw Error(
        `Worktree ${tree.path} of session ${run.options.resume.sourceId} no longer exists.`,
        { cause: error },
      );
    throw error;
  }
}
async function register(run: Dispatch, placement: Placement) {
  const prepared = () =>
    placement.remotePlan
      ? prepareRemote(run, placement, placement.remotePlan)
      : registerInCheckout(run, placement);
  return run.target.registryId
    ? await withAdapterStateLock(
        run.target.registryId,
        prepared,
        run.controller.signal,
      )
    : await prepared();
}

async function waitInQueue(
  { onRegistered, controller }: Dispatch,
  id: string,
  queue: Queue,
  handle: SessionHandle,
) {
  const { position } = queue.position;
  await queue.wait(
    controller.signal,
    onRegistered
      ? undefined
      : () =>
          console.error(
            `taube: queued session ${id}, position ${position} in pool local.`,
          ),
  );
  controller.signal.throwIfAborted();
  await handle.admitted();
  controller.signal.throwIfAborted();
}

async function initializeTurn(
  run: Dispatch,
  id: string,
  handle: SessionHandle,
  limits: Limits,
) {
  const { options } = run;
  if (limits)
    run.queue = await enterQueue(
      id,
      handle.owner,
      limits,
      options.reservedQueueSeq,
    );
  const journal = await openTurnJournal(id, options.requestId);
  run.journal = journal;
  await journal.delivery(false);
  run.journalReady.resolve(journal);
  return journal;
}

async function planManagedCheckout(run: Dispatch, id: string) {
  const { options } = run;
  if (options.verifiedTransfer)
    return (await import("./worktrees/local-transfer.ts")).planLocalWorktree(
      options.verifiedTransfer,
      id,
    );
  if (options.repository)
    return planRemoteWorktree(
      options.repository.url,
      options.repository.ref,
      id,
      { signal: run.controller.signal },
    );
}

async function registerDispatch(
  run: Dispatch,
  {
    id,
    originalCwd,
    limits,
    plan: localPlan,
  }: Pick<Placement, "id" | "originalCwd" | "limits" | "plan">,
) {
  const { options } = run;
  const managed = await planManagedCheckout(run, id);
  const plan = managed ?? localPlan;
  run.preparation = managed;
  if (plan && run.requestRegistration) {
    run.requestRegistration.repositoryClaim = managed?.claim;
    run.requestRegistration.checkoutIdentity = await checkoutStore(plan.common);
    await saveRequestRegistration(options, run.requestRegistration);
  }
  const tree: Worktree | undefined =
    plan?.tree ??
    (options.resume?.worktree && freshWorktree(options.resume.worktree));
  if (tree?.repository)
    tree.delivery = pendingDelivery(tree.repository.source, id);
  const cwd = plan ? plan.cwd : originalCwd;
  if (managed && !run.requestRegistration) await createManaged(managed);
  const placement = {
    id,
    cwd,
    originalCwd: managed ? cwd : originalCwd,
    plan: localPlan,
    remotePlan: run.requestRegistration ? managed : undefined,
    tree,
    limits,
  };
  const { adapter, handle } = await register(run, placement);
  return { adapter, handle, cwd: placement.cwd };
}

async function recoverPreparation(
  run: Dispatch,
  registration: RequestRegistration,
  session: SessionRecord,
) {
  const { id, worktree: tree } = session;
  const { options } = run;
  const claim = registration.repositoryClaim;
  if (claim && tree) {
    if (claim.sessionId !== id) throw startUncertain();
    await verifyClaim(claim);
    run.preparation = { tree, claim };
  } else if (
    registration.phase === "reserved" &&
    (options.repository || options.verifiedTransfer)
  )
    throw startUncertain();
}
async function recoverUnstarted(
  run: Dispatch,
  session: SessionRecord,
  registration: RequestRegistration,
  originalCwd: string,
  receipt?: RegistrationReceipt,
) {
  const { id, cwd, worktree: tree } = session;
  const { options, target, controller } = run;
  const limits = await sessionLimits(target, options.queueTimeoutMs);
  const placement = {
    id,
    cwd,
    tree,
    limits,
    originalCwd:
      options.repository || options.verifiedTransfer ? cwd : originalCwd,
  };
  await recoverPreparation(run, registration, session);
  await lockResume(run, placement);
  if (tree && !options.resume?.worktree) {
    const canBegin =
      registration.phase === "reserved" && !registration.checkoutStarted;
    const begin = canBegin
      ? () => markCheckoutStarted(options, registration)
      : undefined;
    if (
      !(await recoverCheckout(tree, registration.checkoutIdentity, begin).catch(
        () => false,
      ))
    )
      throw startUncertain();
  }
  const adapter = await dispatchAdapter(
    run,
    placement,
    session.launcher ?? run.options.resume?.launcher,
  );
  controller.signal.throwIfAborted();
  resolveEditMode(run, adapter);

  // The request lock and the verified dead owner fence the original worker.
  await removeUnstartedTickets(id);
  await removeSessionEndpoint(id);
  await rm(join(taubeHome(), "turns", `${id}.ndjson`), { force: true });
  await openFollowUps(run, id);
  run.requestRegistration = { ...registration, owner: process.pid };
  const handle = await publishSession(run, placement, adapter, session);
  if (!session.launcher)
    await handle.configureLauncher(
      recordedLauncher(options, adapter, target),
      options.mode,
      options.dispatchDefaults,
    );
  const journal = await initializeTurn(run, id, handle, limits);
  const recoveredReceipt =
    receipt ??
    registrationReceipt(target, options, {
      sessionId: id,
      worktree: tree,
      queue: run.queue?.position,
    });
  run.requestRegistration = {
    ...run.requestRegistration,
    repositoryClaim: undefined,
    receipt: recoveredReceipt,
    phase: "registered",
  };
  await saveRequestRegistration(options, run.requestRegistration);
  return { run: { adapter, handle, cwd, journal }, receipt: recoveredReceipt };
}

async function bindNewRequest(
  options: DirectOptions,
  proposed: RequestRegistration,
) {
  if (
    !options.resume?.worktree &&
    options.cwd &&
    !(await stat(options.cwd)).isDirectory()
  )
    throw new Error("--cwd must be a directory.");
  if (options.replayBinding) await verifyReceiverHome(options.replayBinding);
  return {
    ...proposed,
    routeGeneration: options.routeGeneration,
    receiverHomeId: options.replayBinding ?? (await receiverHomeId(true)),
  };
}

async function recoverReservation(
  options: DirectOptions,
  pending: RequestRegistration,
  proposed: RequestRegistration,
) {
  if (pending.fingerprint !== proposed.fingerprint)
    throw requestConflict(options.requestId);
  await removeSessionEndpoint(await proveUnclaimedOwner(pending));
  if (pending.repositoryClaim) {
    if (
      pending.checkoutStarted ||
      pending.sessionId !== pending.repositoryClaim.sessionId
    )
      throw startUncertain();
    await finishClaim(pending.repositoryClaim);
    pending.repositoryClaim = undefined;
  }
  return pending;
}

async function openNewRegistration<T>(
  run: Dispatch,
  proposed: RequestRegistration,
  open: () => Promise<T>,
) {
  run.requestRegistration = await bindNewRequest(run.options, proposed);
  try {
    return await open();
  } catch (error) {
    const id = run.requestRegistration.sessionId;
    // Cleanup diagnoses the reservation again. Its verdict must not replace
    // the failure that brought us here.
    if (id && !run.record)
      await removeUnclaimedReservation(run.options, id).catch(() => undefined);
    throw error;
  }
}

async function replayOrRecover(
  run: Dispatch,
  existing: NonNullable<Awaited<ReturnType<typeof readRequestRegistration>>>,
  originalCwd: string,
  proposed: RequestRegistration,
) {
  const { requestRegistration: registration, session, record } = existing;
  if (registration.fingerprint !== proposed.fingerprint)
    throw requestConflict(run.options.requestId);
  if (registration.phase === "started" && registration.receipt) {
    if (
      (isActive(session.status) || session.failure?.code === "owner_lost") &&
      (session.adapterProcess === null ||
        session.adapterProcess === "starting") &&
      (await ownerIsDead(record.owner))
    )
      throw startUncertain();
    return { receipt: registration.receipt };
  }
  const state = await ownerState(record.owner);
  if (state === "alive" && registration.receipt)
    return { receipt: registration.receipt };
  if (
    state !== "dead" ||
    !isActive(session.status) ||
    registration.phase === "started"
  )
    throw startUncertain();
  return recoverUnstarted(
    run,
    session,
    registration,
    originalCwd,
    registration.receipt,
  );
}

async function openDispatch(
  run: Dispatch,
  instruction: string | undefined,
  originalCwd: string,
) {
  const { target, options, controller } = run;
  const open = async () => {
    const limits = await sessionLimits(target, options.queueTimeoutMs);
    const id =
      run.requestRegistration?.sessionId ?? options.memberId ?? randomUUID();
    // Only a new dispatch needs the source repository. Replays bypass open.
    const plan =
      options.worktree !== undefined &&
      !options.repository &&
      !options.verifiedTransfer
        ? await planWorktree(
            originalCwd,
            options.worktree,
            options.requestId,
            id,
            options.worktreeBase,
            {
              snapshot: options.worktreeSnapshot,
              sshForwarded: options.sshForwarded,
            },
          )
        : undefined;
    if (run.requestRegistration) {
      Object.assign(run.requestRegistration, {
        sessionId: id,
        owner: process.pid,
        provisionalOwner: await currentOwner(),
        caller: options.caller,
        phase: "reserved",
      });
      await saveRequestRegistration(options, run.requestRegistration);
    }
    await openFollowUps(run, id);
    controller.signal.throwIfAborted();
    const { adapter, handle, cwd } = await registerDispatch(run, {
      id,
      originalCwd,
      limits,
      plan,
    });
    const journal = await initializeTurn(run, id, handle, limits);
    const receipt = registrationReceipt(target, options, {
      sessionId: id,
      setup: handle.setup,
      worktree: handle.worktree,
      queue: run.queue?.position,
    });
    if (run.requestRegistration) {
      Object.assign(run.requestRegistration, {
        receipt,
        phase: "registered",
        repositoryClaim: undefined,
      });
      await saveRequestRegistration(options, run.requestRegistration);
    }
    return { run: { adapter, handle, cwd, journal }, receipt };
  };
  if (
    !(run.onRegistered || options.verifiedTransfer) ||
    !replayableRequest(options)
  )
    return open();

  const proposed = requestRegistration(target, options, instruction);
  type Opening =
    | Awaited<ReturnType<typeof open>>
    | { receipt: RegistrationReceipt; run?: undefined };
  const opening = await withRequestRegistration<Opening>(options, async () => {
    await assertRouteOpen(
      options,
      options.replayBinding,
      options.routeGeneration,
    );
    await finishInterruptedRetirement(options);
    const pending = await unclaimedReservation(options);
    if (pending) {
      run.requestRegistration = await recoverReservation(
        options,
        pending,
        proposed,
      );
      return open();
    }
    const existing = await readRequestRegistration(options);
    if (!existing) return openNewRegistration(run, proposed, open);
    return replayOrRecover(run, existing, originalCwd, proposed);
  });
  if (!opening) throw new Error("Could not lock the dispatch request ID.");
  return opening;
}

async function prepareOpening(
  run: Dispatch,
  instruction: string | undefined,
  originalCwd: string,
) {
  const opening = await openDispatch(run, instruction, originalCwd).catch(
    async (error) => {
      if (run.preparation)
        await rollbackPreparation(run.preparation).catch(() => undefined);
      throw error;
    },
  );
  if (run.preparation) await finishClaim(run.preparation.claim);
  return opening;
}
function emitReplay(run: Dispatch, receipt: RegistrationReceipt) {
  if (run.onRegistered) return;
  console.log(JSON.stringify(receipt));
  run.registered = true;
}
async function dispatch(run: Dispatch): Promise<Outcome> {
  const { target, options, onRegistered, controller } = run;
  const originalCwd = resolve(options.cwd ?? ".");
  const instruction = run.preparePrompt
    ? undefined
    : await readPrompt(
        options,
        controller.signal,
        options.resume && options.resume.sourceStatus !== "completed"
          ? "Check the previous attempt for partial work and verify what is already complete. Continue the original task from the current state without repeating completed actions."
          : undefined,
      );
  controller.signal.throwIfAborted();
  if (target.registryId && !onRegistered)
    await showUpdateHint(target.registryId).catch((error) =>
      console.error(
        `taube: update ${target.registryId}: ${(error as Error).message}`,
      ),
    );
  const setup = await (await import("./worktrees/setup.ts")).checkSetup(
    options,
    !!(options.repository ?? options.verifiedTransfer),
  );
  const opening = await prepareOpening(run, instruction, originalCwd);
  if (onRegistered) {
    controller.signal.throwIfAborted();
    await onRegistered(opening.receipt);
    run.registered = true;
  }
  if (!opening.run) {
    emitReplay(run, opening.receipt);
    return { status: "completed", exitCode: 0, error: null };
  }
  const { adapter, handle, cwd, journal } = opening.run;
  const id = handle.id;
  controller.signal.throwIfAborted();
  if (run.queue) await waitInQueue(run, id, run.queue, handle);
  run.admitted = true;
  // Start authorization has to be durable before the adapter runs, and no
  // earlier: a worker killed while queued must stay recoverable.
  if (run.requestRegistration)
    await authorizeRequestStart(options, run.requestRegistration);
  await (await import("./worktrees/setup.ts")).runSetup(
    setup,
    cwd,
    controller.signal,
    handle,
  );
  if (run.permissions)
    run.permissionChannel = await openPermissionChannel(
      id,
      options.caller,
      options.dispatcher ?? null,
      run.permissions,
    );
  return runAdapter(
    target,
    adapter,
    instruction,
    cwd,
    handle,
    controller.signal,
    run.chunks,
    run.followUps,
    journal,
    options,
    !onRegistered,
    run.queue,
    run.permissions,
    run.interrupts,
    run,
  );
}

async function closeChannels({
  permissionChannel,
  channel,
  questionChannel,
}: Dispatch) {
  try {
    await Promise.all([
      permissionChannel?.close(),
      channel?.close(),
      questionChannel?.close(),
    ]);
  } catch (error) {
    console.error(
      "taube: could not close the session channel:",
      errorMessage(error),
    );
  }
}

function abortOutcome(
  { controller: { signal }, ownerLost, requestedStop }: Dispatch,
  outcome: Outcome,
): Outcome {
  if (signal.reason === ownerLost) return ownerLost;
  if (signal.reason === requestedStop)
    return {
      status: "interrupted",
      exitCode: exitCodes.stopRequested,
      error: requestedStop.message,
    };
  if (signal.aborted) return signalOutcome(signal.reason);
  return outcome;
}

// A successful dispatch fails when its records cannot be finished.
function finishFailure(outcome: Outcome, message: string): Outcome {
  if (outcome.exitCode === 0)
    return { status: "failed", exitCode: exitCodes.failure, error: message };
  console.error(`taube: ${message}`);
  return outcome;
}

async function closeJournal(
  { journal, record, interrupts }: Dispatch,
  outcome: Outcome,
) {
  try {
    await interrupts.discardPending(journal);
    const lastTurn = journal?.activeTurn;
    await journal?.close(outcome.status);
    if (lastTurn != null) await record?.sample(lastTurn, "running");
    return outcome;
  } catch (error) {
    interrupts.unpersisted();
    return finishFailure(
      outcome,
      `could not finish turn journal: ${errorMessage(error)}`,
    );
  }
}

async function writeResult({
  options,
  record,
}: Dispatch): Promise<ResultFileOutcome> {
  if (options.relayResult) {
    try {
      const turn = record
        ? await readLatestTurnText(record.id, true, true)
        : { turnNumber: null };
      console.log(JSON.stringify({ taubeResult: turn }));
    } catch (error) {
      console.log(JSON.stringify({ taubeResultError: errorMessage(error) }));
    }
    return noResultFile;
  }
  if (!options.resultFile || !record) return noResultFile;
  try {
    const turn = await readLatestTurnText(record.id, true, true);
    return await writeResultFile(options.resultFile, turn, !!options.memberId);
  } catch (error) {
    return resultFileFailure(options.resultFile, error);
  }
}

function modelReport({ journal }: Dispatch) {
  return (
    journal?.usageModels.report() ?? {
      reportedModelSource: "unavailable" as const,
    }
  );
}
type ModelReport = ReturnType<typeof modelReport>;

async function finishRecord(
  run: Dispatch,
  outcome: Outcome,
  models: ModelReport,
  file: ResultFileOutcome,
) {
  const { record, interrupts } = run;
  try {
    await record?.sample(null, outcome.status);
    if (record?.worktree?.repository) {
      run.delivering = true;
      for (const warning of await deliverResult(
        record.id,
        record.worktree,
        {
          partial: outcome.status !== "completed",
          signal: run.controller.signal,
        },
        record.saveDelivery,
      ).finally(() => {
        run.delivering = false;
      }))
        console.error(warning);
    }
    await record?.finish(outcome.status, outcome.exitCode, {
      error: outcome.error,
      failure: outcome.failure,
      ...models,
      ...file,
      restoreFailed:
        (outcome.status !== "completed" && record.restoringSelection) ||
        undefined,
    });
    return outcome;
  } catch (error) {
    interrupts.unpersisted();
    return finishFailure(
      outcome,
      `could not finish session record: ${errorMessage(error)}`,
    );
  }
}

function reportError({ target, options, chunks }: Dispatch, outcome: Outcome) {
  if (isWorktreeFailure(outcome.failure)) {
    if (!chunks) console.error(`taube: ${outcome.error}`);
    return;
  }
  const request =
    options.requestId === undefined
      ? ""
      : ` requestId=${JSON.stringify(options.requestId)}`;
  const context = outcome.failure
    ? ` [${outcome.failure.code} target=${target.id}${request}]`
    : "";
  console.error(
    outcome.failure?.code === "permission_required"
      ? `taube:${context} ${outcome.error}`
      : `taube: ${outcome.error}${context}`,
  );
}

function printJson(
  { target, options, record, selection, journal }: Dispatch,
  chunks: string[],
  outcome: Outcome,
  file: ResultFileOutcome,
  models: ModelReport,
) {
  console.log(
    JSON.stringify({
      target: target.id,
      sessionId: record?.id ?? null,
      requestId: options.requestId,
      resumedFromSessionId: options.resume?.sourceId,
      acpSessionId: record?.acpSessionId ?? null,
      selection: record?.selection ?? selection,
      dispatchDefaults: options.dispatchDefaults,
      sessionMode: record?.sessionMode,
      warnings: record?.warnings,
      setup: record?.setup,
      worktree: record?.worktree,
      pushCheck: record?.worktree?.pushCheck,
      callerTools: record?.callerTools,
      progress: record?.progress,
      eventWatermark: record?.eventWatermark,
      ...record?.times,
      interrupted: record?.interrupted,
      ...outcome,
      promptDelivered: record ? record.promptDelivered : false,
      ...file,
      text: chunks.join(""),
      ...models,
      finalResponse:
        outcome.status === "completed" ? journal?.finalResponse : undefined,
    }),
  );
}

async function finish(run: Dispatch, result: Outcome) {
  let outcome = await closeJournal(run, abortOutcome(run, result));
  const file = await writeResult(run);
  const models = modelReport(run);
  outcome = await finishRecord(run, outcome, models, file);
  // The final write can itself discover that a reader closed the record.
  if (run.controller.signal.reason === run.ownerLost) outcome = run.ownerLost;
  if (outcome.failure?.code === "git_missing") {
    const host = run.options.repository?.host;
    const name = isHostName(host) ? host : undefined;
    outcome = { ...outcome, ...gitMissingDiagnostic(name) };
  }
  if (run.onRegistered && !run.registered) {
    const message = outcome.error ?? "Dispatch registration failed.";
    if (outcome.failure) throw new DispatchError(message, outcome.failure);
    throw new Error(message);
  }
  if (outcome.error) reportError(run, outcome);
  if (file.resultFileError && (run.onRegistered || outcome.exitCode === 0))
    outcome = { ...outcome, exitCode: exitCodes.failure };
  if (run.chunks) printJson(run, run.chunks, outcome, file, models);
  return outcome;
}

export async function runDirectAcp(
  target: Target,
  options: DirectOptions,
  onRegistered?: OnRegistered,
): Promise<number> {
  const step = process.env.TAUBE_WORKFLOW_STEP;
  delete process.env.TAUBE_WORKFLOW_STEP;
  const preparePrompt =
    !!(step && options.dispatcher && options.requestId) &&
    process.env.TAUBE_WORKFLOW_ATTEMPT_OWNER ===
      `${options.dispatcher}/${options.requestId}`;
  if (preparePrompt && step && options.dispatcher)
    options.workflow = { runId: options.dispatcher, step };
  const controller = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const onSignal = (signal: NodeJS.Signals) => controller.abort(signal);
  for (const signal of signals) process.on(signal, onSignal);
  const run: Dispatch = {
    target,
    options,
    preparePrompt,
    onRegistered,
    controller,
    requestedStop: new Error("Interrupted by session stop request."),
    ownerLost: {
      status: "interrupted",
      exitCode: exitCodes.ownerLost,
      error: "Interrupted because the runner lost its session record.",
      failure: { code: "owner_lost" },
    },
    followUps: new FollowUpQueue(),
    interrupts: new InterruptControl(),
    journalReady: Promise.withResolvers<TurnJournal | undefined>(),
    selection: initialSelection(options),
    permissions:
      options.permissionMode === "caller" ? new CallerPermissions() : undefined,
    chunks: options.output === "json" ? [] : undefined,
    admitted: false,
    registered: false,
  };
  let outcome: Outcome;
  let closing: Promise<void> | undefined;
  try {
    outcome = await dispatch(run);
  } catch (error) {
    outcome = failureOutcome(error);
  } finally {
    run.followUps.close();
    run.journalReady.resolve(undefined);
    // An accepted interrupt keeps its socket until the records are final.
    // A managed push can still be stopped after the adapter exits.
    if (!run.record?.worktree?.repository) closing = closeChannels(run);
  }
  try {
    if (!run.registered || run.record) outcome = await finish(run, outcome);
  } finally {
    run.interrupts.release();
    await (closing ?? closeChannels(run));
    run.resumeLock?.close();
    await run.queue?.close();
    for (const signal of signals) process.off(signal, onSignal);
  }
  return commandExitCode(run, outcome);
}

// Publishing can fail after a successful adapter outcome has been recorded.
function commandExitCode(run: Dispatch, outcome: Outcome) {
  return (
    outcome.exitCode ||
    (run.record?.worktree?.delivery?.status === "failed"
      ? exitCodes.failure
      : 0)
  );
}

type SessionUpdate = SessionNotification["update"];
type UpdateOf<K extends SessionUpdate["sessionUpdate"]> = Extract<
  SessionUpdate,
  { sessionUpdate: K }
>;
type ToolSummary = ReturnType<PermissionTools["denied"]>;
type QueuedFollowUp = NonNullable<ReturnType<FollowUpQueue["next"]>>;
type Configuration = ReturnType<typeof sessionConfiguration>;
type OpenedSession = Awaited<ReturnType<GenericAcpClient["openSession"]>>;
type AdapterExit = {
  exitSignal: NodeJS.Signals | null;
  status: number | null;
};
// A turn either ends the run or lets it continue with queued follow-ups.
// An interrupted turn continues with the interrupt's message.
type TurnResult =
  | { done: true; stopReason: StopReason | undefined }
  | { done: false; stopReason: StopReason; redirect?: Reservation };
type Decide = (
  by: Parameters<typeof permissionDecision>[1],
  option?: string,
) => void;
// Either the run ends with a stop reason or it sends the next prompt.
type TurnStep =
  | { end: true; stopReason: StopReason | undefined }
  | {
      end: false;
      text: string;
      messageId: string;
      handoff?: Reservation;
      answersQuestionId?: string;
    };

function launchFailure(error: unknown) {
  return new DispatchError(errorMessage(error), {
    code: "adapter_launch_failed",
    errno: (error as NodeJS.ErrnoException)?.code,
  });
}

type AdapterStartOptions = {
  fail: (error: unknown) => void;
  installedOnly?: boolean;
  bufferStderr: boolean;
};

function launchAdapter(
  adapter: Adapter,
  cwd: string,
  record: SessionHandle,
  { fail, bufferStderr }: AdapterStartOptions,
) {
  let spawned: ReturnType<typeof spawnAdapter>;
  try {
    const env = {
      ...adapter.env,
      ...(process.env.TAUBE_WORKFLOW_DEPTH && {
        TAUBE_WORKFLOW_DEPTH: process.env.TAUBE_WORKFLOW_DEPTH,
      }),
      ...(process.env.TAUBE_WORKFLOW_PROCESS_OWNER && {
        TAUBE_WORKFLOW_PROCESS_OWNER: process.env.TAUBE_WORKFLOW_PROCESS_OWNER,
      }),
      ...(process.env.TAUBE_WORKFLOW_ATTEMPT_OWNER && {
        TAUBE_WORKFLOW_ATTEMPT_OWNER: process.env.TAUBE_WORKFLOW_ATTEMPT_OWNER,
      }),
      TAUBE_DISPATCHER: record.id,
      ...(process.platform === "linux" && { TAUBE_PROCESS_OWNER: record.id }),
      TAUBE_INHERITED_CALLER_SIGNALS: adapterCallerBaseline(adapter.env),
    };
    spawned = spawnAdapter(adapter, cwd, env, bufferStderr);
  } catch (error) {
    throw launchFailure(error);
  }
  const { child } = spawned;
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
    child.once("error", (error) => {
      fail(launchFailure(error));
      done();
    });
  });
  return { ...spawned, exited };
}

async function startAdapter(
  adapter: Adapter,
  cwd: string,
  record: SessionHandle,
  signal: AbortSignal,
  queue: Queue | undefined,
  target: Target,
  options: AdapterStartOptions,
) {
  let spawned: ReturnType<typeof launchAdapter> | undefined;
  try {
    await record.checkedWrite(async () => {
      await queue?.mark("starting");
      if (options.installedOnly) {
        const { recheckInstalledLauncher, currentInstalledRegistryIdentity } =
          await import("./installed-target.ts");
        await recheckInstalledLauncher(target, cwd, adapter.launcher);
        adapter.installedRegistryId = await currentInstalledRegistryIdentity(
          adapter.installedRegistryId,
          adapter.launcher,
        );
      }
      signal.throwIfAborted();
      spawned = launchAdapter(adapter, cwd, record, options);
      const pid = spawned.child.pid;
      await queue?.mark(pid ? { pid, pgid: pid } : null);
    });
  } catch (error) {
    if (spawned) await stopAdapter(spawned.child, spawned.exited, record.id);
    throw error;
  }
  if (!spawned) {
    signal.throwIfAborted();
    throw new Error("Session fenced before adapter startup.");
  }
  return spawned;
}

function updateInBackground(
  target: Target,
  adapter: Adapter,
  installedOnly?: boolean,
) {
  if (
    installedOnly ||
    !target.registryId ||
    !["managed", "registry-install", "npx"].includes(adapter.source)
  )
    return;
  void startUpdate(target.registryId, adapter.source === "npx").catch(
    (error) => {
      console.error(
        `taube: update ${target.registryId}: ${(error as Error).message}`,
      );
    },
  );
}

function selectionChange(
  from: Selection["confirmed"],
  confirmed: Selection["confirmed"],
) {
  const model =
    from.model !== confirmed.model
      ? { from: from.model, to: confirmed.model }
      : undefined;
  const effort =
    from.effort !== confirmed.effort
      ? { from: from.effort, to: confirmed.effort }
      : undefined;
  return { model, effort };
}

function isToolUpdate(
  update: SessionUpdate,
): update is UpdateOf<"tool_call" | "tool_call_update"> {
  return (
    update.sessionUpdate === "tool_call" ||
    update.sessionUpdate === "tool_call_update"
  );
}

// Updates that belong to a turn, unlike session-wide state such as usage.
const turnUpdates = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);
function isTurnUpdate(update: SessionUpdate) {
  return turnUpdates.has(update.sessionUpdate);
}

function offersCompact(update: UpdateOf<"available_commands_update">) {
  return (
    Array.isArray(update.availableCommands) &&
    update.availableCommands.some((command) => command?.name === "compact")
  );
}

function isSessionOpen(message: AnyMessage) {
  return (
    "method" in message &&
    "id" in message &&
    (message.method === "session/new" ||
      message.method === "session/load" ||
      message.method === "session/resume")
  );
}

function restoreError(error: unknown, restore: boolean) {
  if (!restore || (error instanceof RequestError && error.code === -32000))
    return error;
  if (error instanceof DispatchError)
    return new DispatchError(
      `Could not restore the source selection: ${error.message}`,
      error.failure,
    );
  return new Error(
    `Could not restore the source selection: ${errorMessage(error)}`,
    { cause: error },
  );
}

// Codex can send this load notice either during replay or at the head of
// the first reply. Match the exact notice and the recorded model only.
function codexLoadNotice(text: string, model: string | null | undefined) {
  if (!model || text.length > 1024) return false;
  const match =
    /^Warning: This session was recorded with model `([a-zA-Z0-9._:/-]+)` but is resuming with `([a-zA-Z0-9._:/-]+)`. Consider switching back to `\1` as it may affect Codex performance\.$/.exec(
      text.trim(),
    );
  return match?.[1] === model && match[2] !== model;
}

function followUpText(request: FollowUp) {
  return request.type === "message" ? request.text : "/compact";
}

function permissionOutcome(
  summary: ToolSummary,
  rejected: boolean,
  permissionError: string,
  failure: unknown,
): Outcome {
  const tool = [summary.toolKind, summary.toolTitle]
    .filter(Boolean)
    .join(" / ");
  const reason = rejected
    ? "The caller rejected the ACP permission request."
    : permissionError;
  return {
    status: "failed",
    exitCode: exitCodes.failure,
    error: `${reason}${tool ? ` Tool: ${tool}.` : ""}${rejected ? "" : " Use --allow KIND[:PATTERN] or --permission-mode caller."}`,
    failure: {
      code: rejected ? "permission_rejected" : "permission_required",
      ...summary,
      acpErrorCode:
        failure instanceof RequestError && Number.isSafeInteger(failure.code)
          ? failure.code
          : undefined,
    },
  };
}

function exitFailure(
  failure: unknown,
  failedExitCode: number,
  disconnected: boolean,
): Outcome {
  const message =
    failure instanceof Error ? failure.message : String(failure ?? "");
  return {
    status: "failed",
    exitCode: failedExitCode,
    error:
      (!disconnected && message) ||
      `adapter exited with status ${failedExitCode}`,
    failure:
      failure instanceof DispatchError
        ? failure.failure
        : {
            code: "adapter_exited",
            exitCode: failedExitCode,
            acpErrorCode:
              failure instanceof RequestError ? failure.code : undefined,
          },
  };
}

function stopOutcome(stopReason: StopReason | undefined): Outcome {
  if (!stopReason)
    throw new Error("The adapter returned an incomplete prompt response.");
  if (stopReason === "end_turn")
    return { status: "completed", exitCode: exitCodes.success, error: null };
  const cancelled = stopReason === "cancelled";
  return {
    status: cancelled ? "interrupted" : "failed",
    exitCode: cancelled
      ? exitCodes.adapterCancelled
      : exitCodes.adapterStoppedEarly,
    error: `target stopped with ${stopReason}`,
    failure: { code: "stop_reason", stopReason },
  };
}

async function turnOutcome(
  target: Target,
  checkedAt: string,
  stopReason: StopReason | undefined,
  failure: unknown,
  { exitSignal, status }: AdapterExit,
  disconnected: (cause: unknown) => boolean,
): Promise<Outcome> {
  // Node also uses negative errno values when the child could not start.
  const failedExitCode = status !== null && status > 0 ? status : undefined;
  if (failure instanceof RequestError && failure.code === -32000) {
    await rememberAuth(target, false, checkedAt);
    return {
      status: "failed",
      exitCode: failedExitCode ?? 1,
      failure: { code: "auth_required", acpErrorCode: failure.code },
      error: `Authentication required. Sign in to ${target.id} before dispatching.`,
    };
  }
  // The prompt response is the result of the turn. An adapter that fails its
  // own shutdown afterwards must not turn a finished answer into a failure.
  const completed = stopReason === "end_turn" && !failure;
  if (completed && failedExitCode !== undefined)
    console.error(
      `taube: warning: adapter exited with status ${failedExitCode} after the turn completed`,
    );
  if (failedExitCode !== undefined && !completed)
    return exitFailure(failure, failedExitCode, disconnected(failure));
  if (failure instanceof DispatchError) return failureOutcome(failure);
  if (exitSignal)
    return {
      ...signalOutcome(exitSignal),
      failure: { code: "adapter_exited", signal: exitSignal },
    };
  if (disconnected(failure))
    return {
      ...failureOutcome(failure),
      failure: { code: "transport_closed" },
    };
  if (failure) return failureOutcome(failure);
  return stopOutcome(stopReason);
}

function callerProbeReport(evidence: object) {
  if (
    process.env.TAUBE_TEST_CALLER_TOOLS === "1" ||
    process.env.TAUBE_CALLER_TOOL_DIAGNOSTICS === "1" ||
    process.env.TAUBE_ENABLE_QUALIFIED_CALLER_TOOLS === "1"
  )
    console.error(`taube caller-tool probe ${JSON.stringify(evidence)}`);
}

function fixtureBlockingBudget() {
  const ms = Number(process.env.TAUBE_TEST_CALLER_BLOCKING_MS ?? 500);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 15_000 ? ms : 500;
}

function scriptedBlockingBudget(
  adapter: Adapter,
  name?: string,
  remote?: boolean,
) {
  if (remote || name !== "taube-test-acp-caller-tools") return 0;
  return adapter.args.some((arg) =>
    /(?:^|[/\\])taube-test-acp\.(?:js|ts)$/.test(arg),
  )
    ? fixtureBlockingBudget()
    : 0;
}

function admissionReason(capacity: number) {
  return capacity > 0 ? undefined : "question_admission_disabled";
}

function canAnswerQuestion(
  { questionChannel, options }: Dispatch,
  capacity: number,
) {
  // A forwarded dispatch needs a sender that can relay a later answer.
  return (
    capacity > 0 &&
    !!questionChannel &&
    (!options.remote || options.remoteAnswers === true)
  );
}

// A workflow step reads its prompt after preparation and never qualifies for
// caller tools, so its brief and question context stay empty.
const briefOf = (instruction?: string) => instruction ?? "";

// A workflow child confirms its live conversation and effective permissions
// before the run writes the chosen message to its standard input.
async function preparedPrompt({
  requestId,
  sessionId,
  native,
  resumed,
  verifyMode,
  signal,
}: {
  requestId: string | undefined;
  sessionId: string;
  native: string;
  resumed: boolean;
  verifyMode: () => void;
  signal: AbortSignal;
}) {
  if (!requestId) throw Error("Missing workflow request identity.");
  verifyMode();
  await acknowledgePreparation({ requestId, sessionId, native, resumed });
  return await readPrompt({}, signal);
}

async function runAdapter(
  target: Target,
  adapter: Adapter,
  instruction: string | undefined,
  cwd: string,
  record: SessionHandle,
  signal: AbortSignal,
  chunks: string[] | undefined,
  followUps: FollowUpQueue,
  journal: TurnJournal,
  {
    installedOnly,
    workflow,
    requestId,
    model: requestedModel,
    acceptEdits,
    mode,
    resume,
    allowances = [],
    relayResult,
    interruptNote = true,
  }: Pick<
    DirectOptions,
    | "installedOnly"
    | "workflow"
    | "requestId"
    | "acceptEdits"
    | "model"
    | "mode"
    | "resume"
    | "allowances"
    | "interruptNote"
    | "relayResult"
  >,
  foreground: boolean,
  queue: Queue | undefined,
  permissions: CallerPermissions | undefined,
  interrupts: InterruptControl,
  dispatchState: Dispatch,
): Promise<Outcome> {
  signal.throwIfAborted();
  let authStarted = new Date().toISOString();
  await record.adapterProcess("starting");
  signal.throwIfAborted();
  const { promise: failed, reject: fail } = Promise.withResolvers<never>();
  void failed.catch(() => {});
  const capacity = (await readConfig()).maxPendingQuestions ?? 8;
  const briefText = briefOf(instruction);
  const caller = new CallerTools({
    record,
    journal,
    instruction: briefText,
    cwd,
    signal,
    deadlineMs: dispatchState.options.questionDeadlineMs,
    questionCapacity: capacity,
    reserve: (id) => followUps.reserveAnswer(id),
    release: (id) => followUps.releaseAnswer(id),
    enqueue: (request, id, commit) =>
      followUps.accept(request, id, journal, commit),
    onQuestion(question) {
      if (workflow && process.connected)
        process.send?.({ questionPending: question.id, sessionId: record.id });
      if (foreground)
        console.error(
          `taube: question pending. Run: taube sessions questions ${record.id}`,
        );
    },
    fail,
  });
  dispatchState.answer = (request, messageId) =>
    caller.acceptManual(request, messageId);
  const mcp = callerMcp({
    ask: () => canAnswerQuestion(dispatchState, capacity),
    askUnavailableReason: admissionReason(capacity),
    sessionId: () => sessionId,
    onRegistered: record.setCallerTools,
    call(name, args) {
      if (!capture || stopped() || interruption)
        throw new Error("Caller tools require an active prompt.");
      confirmStart();
      return caller.call(name, args);
    },
  });
  // An adapter can echo credentials on stderr as well as in an RPC error.
  // Buffer even in debug mode and keep diagnostics only until registration.
  const externalMcp = !!dispatchState.options.mcpServers?.length;
  const { child, finishStderr, exited } = await startAdapter(
    adapter,
    cwd,
    record,
    signal,
    queue,
    target,
    { fail, installedOnly, bufferStderr: externalMcp },
  );
  updateInBackground(target, adapter, installedOnly);
  const adapterTransportErrors = new WeakSet<Error>();
  const failTransport = (error: Error) => {
    adapterTransportErrors.add(error);
    fail(error);
  };
  let sessionId: string | undefined;
  // session/new can advertise commands before we know which session it opened.
  const earlyCompact = new Set<string>();
  let loadedOptions: SessionConfigOption[] | undefined;
  let capture: FinalResponseCapture | undefined;
  let configuration: Configuration | undefined;
  let finished = false;
  let saving: Promise<void> | undefined;
  const report = async (confirmed: Selection["confirmed"]) => {
    if (finished) return;
    const at = new Date().toISOString();
    const { model, effort } = selectionChange(
      record.selection.confirmed,
      confirmed,
    );
    if (firstTurnStarted && sessionId && (model || effort))
      observe(sessionId, { type: "selection", at, model, effort });
    saving = record.confirm(confirmed, configuration?.configIds, at);
    await saving;
  };
  const hasCommandAllowances = allowances.some((spec) =>
    spec.startsWith("execute:"),
  );
  const tools = new PermissionTools(!!permissions, allowances.length > 0);
  const shellInputQuirk = "claude-shell-input";
  let claudeShellInput =
    targetTaubeFields(target)?.quirks?.includes(shellInputQuirk) ?? false;
  let permissionDenied: ToolSummary | undefined;
  let permissionRejected: ToolSummary | undefined;
  const permissionError = permissions
    ? "The ACP permission request was cancelled."
    : "The adapter requested permission during a non-interactive dispatch.";
  let graceTimer: NodeJS.Timeout | undefined;
  const failAfterGrace = (reason: Error) => {
    graceTimer ??= setTimeout(() => fail(reason), shutdownGrace);
  };
  const stopped = () => finished || signal.aborted || !!permissionDenied;

  let flushed = Promise.resolve();
  let persisted = Promise.resolve();
  const persist = (write: Promise<void>) => {
    if (persisted === write) return;
    persisted = write;
    void write.catch(fail);
  };
  // Keep setup text and updates racing the prompt write in wire order.
  const early = new EarlyBuffer();
  let queuedAt: string | undefined;
  function writeEvent(event: Observation, observedInTurn = true) {
    const result = journal.observe(event);
    if (result) {
      persist(result.write);
      if (journal.activeTurn === null) return;
      const write = record.observeTurn(
        observedInTurn ? result.activityAt : undefined,
        result.firstOutput ? event.at : undefined,
        fail,
      );
      if (write) persist(write);
    }
  }
  function observe(id: string, event: Observation) {
    if (sessionId !== undefined && id !== sessionId) return;
    if (capture && !pendingPrompt) writeEvent(event);
    else if (!firstTurnStarted || capture || event.type === "selection")
      early.push(id, event, !!capture);
  }
  function flush(inTurn: boolean) {
    early.flush(
      sessionId,
      (event, observedInTurn) => {
        // Setup events can join the first turn's history when delivery succeeds.
        if (inTurn || event.type !== "selection")
          writeEvent(event, observedInTurn);
      },
      (count) => persist(journal.omit(count)),
      journal.rememberOmission,
      journal.rememberKind,
    );
  }
  let pendingSince: number | undefined;
  let firstTurnStarted = false;
  let pendingPrompt:
    | {
        text: string;
        messageId?: string;
        capture: FinalResponseCapture;
        handoff?: Reservation;
        answersQuestionId?: string;
      }
    | undefined;
  // The interrupt that cancelled the running turn and waits for its end.
  let interruption: Reservation | undefined;
  // A -32800 reply after Taube's own cancel ends the turn as cancelled.
  let cancelSent = false;
  let promptWrite = Promise.resolve();
  const writeText = (chunk: string) => {
    if (chunks) {
      chunks.push(chunk);
      return;
    }
    flushed = new Promise<void>((done) => {
      process.stdout.write(
        relayResult ? `${JSON.stringify({ taubeText: chunk })}\n` : chunk,
        (error) => {
          if (error) fail(error);
          done();
        },
      );
    });
  };
  // Gate reads from the child on downstream writes. This also bounds queued
  // updates when the SDK consumes its NDJSON input faster than stdout drains.
  const input = adapterOutput(child.stdout, async () => {
    await Promise.all([
      flushed,
      journal.backpressure,
      saving,
      pendingPrompt && early.length ? promptWrite : undefined,
    ]);
  });
  // A web stream made with Writable.toWeb can acknowledge a small write
  // before the pipe reports EPIPE. Confirm each envelope at the pipe instead.
  const output = new WritableStream<Uint8Array>({
    write(bytes) {
      return new Promise<void>((done, reject) => {
        child.stdin.write(bytes, (error) => {
          if (error) {
            adapterTransportErrors.add(error);
            reject(error);
          } else done();
        });
      });
    },
  });
  const transport = ndJsonStream(output, input);
  const outbound = transport.writable.getWriter();
  // An adapter can send text in the same pipe read as the session-open reply.
  // Let openSession install the session ID before dispatching the next envelope.
  let openRequestId: string | number | null | undefined;
  const sessionOpened = Promise.withResolvers<void>();
  let promptRequestId: typeof openRequestId;
  let hasSentPrompt = false;

  function onToolUpdate(
    id: string,
    update: UpdateOf<"tool_call" | "tool_call_update">,
  ) {
    const initial = update.sessionUpdate === "tool_call";
    const known = tools.update(id, update, initial);
    if (sessionId === undefined) return;
    // A refinement resends only changed fields. Permission tracking can forget
    // a call before the journal does, so fall back to the latest kind the
    // early buffer or the journal recorded for it.
    const { toolTitle } = known.summary;
    const toolKind =
      known.summary.toolKind ??
      early.toolKind(update.toolCallId) ??
      journal.toolKind(update.toolCallId) ??
      "other";
    const name = known.toolName ?? undefined;
    const fallback = name ?? toolTitle ?? toolKind;
    const { title, titled } = journalSubject(update, toolKind, fallback);
    observe(sessionId, {
      type: "tool",
      at: new Date().toISOString(),
      initial,
      toolCallId: update.toolCallId,
      kind: toolKind,
      status: update.status,
      title,
      titled,
      toolName: name,
    });
  }
  function onCommandsUpdate(
    id: string,
    update: UpdateOf<"available_commands_update">,
  ) {
    const available = offersCompact(update);
    if (sessionId !== undefined) followUps.compactAvailable = available;
    else if (available) earlyCompact.add(id);
    else earlyCompact.delete(id);
  }
  function onUsageUpdate(update: UpdateOf<"usage_update">) {
    if (capture) journal.usageModels.observe(update._meta);
    const write = record.reportContextWindow(update);
    if (write) {
      saving = write;
      void write.catch(fail);
    }
  }
  function onMessageChunk(id: string, update: UpdateOf<"agent_message_chunk">) {
    capture?.add(update);
    if (update.content.type !== "text") return;
    const { text } = update.content;
    if (capture) writeText(text);
    if (isSubagentChunk(update)) return;
    const key = messageKey(update);
    observe(id, {
      type: "text",
      text,
      messageKey: key,
      at: new Date().toISOString(),
    });
  }
  // Updates of the session this run opened.
  function onOpenSessionUpdate(id: string, update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case "current_mode_update":
        configuration?.modeChanged(update.currentModeId);
        return;
      case "usage_update":
        return onUsageUpdate(update);
      case "config_option_update":
        if (configuration)
          void report(configuration.applyOptions(update.configOptions)).catch(
            fail,
          );
        return;
      case "agent_message_chunk":
        return onMessageChunk(id, update);
    }
  }
  let checkLoadNotice = Boolean(resume);
  function consumeLoadNotice(id: string, update: SessionUpdate) {
    if (
      !checkLoadNotice ||
      (target.id !== "codex" && target.registryId !== "codex-acp") ||
      id !== resume?.acpSessionId ||
      update.sessionUpdate !== "agent_message_chunk" ||
      update.content.type !== "text" ||
      isSubagentChunk(update)
    )
      return false;
    const { text } = update.content;
    if (capture && text.trim()) checkLoadNotice = false;
    if (!codexLoadNotice(text, resume.sourceSelection?.confirmed.model))
      return false;
    checkLoadNotice = false;
    const warning = text.trim();
    console.error(`taube: ${warning}`);
    persist(record.addWarning(warning));
    return true;
  }
  function onSessionUpdate({ sessionId: id, update }: SessionNotification) {
    if (finished || (sessionId !== undefined && id !== sessionId)) return;
    if (!acceptTurnUpdate(id, update)) return;
    if (isToolUpdate(update)) return onToolUpdate(id, update);
    if (update.sessionUpdate === "available_commands_update")
      return onCommandsUpdate(id, update);
    if (sessionId !== undefined) return onOpenSessionUpdate(id, update);
    if (
      id === resume?.acpSessionId &&
      update.sessionUpdate === "config_option_update"
    )
      loadedOptions = update.configOptions;
  }
  function acceptTurnUpdate(id: string, update: SessionUpdate) {
    if (consumeLoadNotice(id, update)) return false;
    if (!isTurnUpdate(update)) return true;
    if (capture) confirmStart();
    return !hasSentPrompt || !!capture;
  }

  function decidePermission(
    id: string,
    request: PermissionEvent,
    by: Parameters<typeof permissionDecision>[1],
    option?: string,
  ) {
    const event = permissionDecision(
      request,
      by === "adapter" && connection.signal.aborted ? "runner" : by,
      option,
    );
    if (request.expiresAt && !pendingPrompt && firstTurnStarted)
      writeEvent(event);
    else observe(id, event);
    if (
      request.expiresAt &&
      !permissions?.hasPending &&
      pendingSince !== undefined
    ) {
      persist(
        record.updateTiming({
          permissionWaitMs:
            (record.times.timing?.permissionWaitMs ?? 0) +
            Math.max(0, Date.parse(event.decidedAt) - pendingSince),
        }),
      );
      pendingSince = undefined;
    }
  }
  // Only a request for a tool of the running turn can be allowed.
  function mayAllow(
    params: RequestPermissionRequest,
    requestSignal: AbortSignal,
  ) {
    return (
      !!capture &&
      !requestSignal.aborted &&
      !connection.signal.aborted &&
      params.sessionId === sessionId &&
      !stopped()
    );
  }
  function allowanceResponse(
    params: RequestPermissionRequest,
    toolCall: ToolCallUpdate,
    request: PermissionEvent,
    summary: ToolSummary,
    decide: Decide,
  ) {
    const option = request.options.find(
      (option) => option.kind === "allow_once",
    );
    const allowance =
      option &&
      request.options.filter((o) => o.optionId === option.optionId).length ===
        1 &&
      tools.matchingAllowance(
        allowances,
        params.sessionId,
        toolCall,
        summary.toolKind,
        claudeShellInput,
        cwd,
      );
    if (!allowance || !option) return;
    request.allowance = allowance;
    decide("allowance", option.optionId);
    return {
      outcome: { outcome: "selected" as const, optionId: option.optionId },
    };
  }
  function deniedTool(params: RequestPermissionRequest): ToolSummary {
    return params.toolCall
      ? tools.denied(params.sessionId, params.toolCall)
      : {};
  }
  function askCaller(
    params: RequestPermissionRequest,
    toolCall: ToolCallUpdate,
    request: PermissionEvent,
    summary: ToolSummary,
    decide: Decide,
    requestSignal: AbortSignal,
  ) {
    const decision = permissions?.request(
      tools.describe(params.sessionId, toolCall, summary.toolKind ?? "other"),
      params.options,
      requestSignal,
      permissionAction(
        { ...toolCall, kind: summary.toolKind },
        claudeShellInput,
      ),
      request.requestId,
      {
        admitted(expiresAt) {
          request.expiresAt = expiresAt;
          if (workflow && process.connected)
            process.send?.({ permissionPending: request.requestId });
          pendingSince ??= Date.parse(request.at);
          observe(params.sessionId, request);
        },
        decided: decide,
      },
    );
    if (!decision) return;
    if (foreground)
      console.error(
        `taube: permission pending. Run: taube sessions permissions ${record.id}`,
      );
    const pending = record.setPermissionPending(true);
    if (pending) persist(pending);
    return decision;
  }
  function callerResponse(
    params: RequestPermissionRequest,
    summary: ToolSummary,
    optionId: string | undefined,
    requestSignal: AbortSignal,
  ) {
    // A decision exists only with caller permissions.
    const settled = record.setPermissionPending(!!permissions?.hasPending);
    if (settled) persist(settled);
    if (optionId === undefined || stopped() || requestSignal.aborted) return;
    const kind = params.options.find(
      (option) => option.optionId === optionId,
    )?.kind;
    if (kind === "reject_once" || kind === "reject_always")
      permissionRejected = summary;
    return { outcome: { outcome: "selected" as const, optionId } };
  }
  function refusePermission(
    params: RequestPermissionRequest,
    request: PermissionEvent,
    summary: ToolSummary,
    decide: Decide,
  ) {
    if (!request.expiresAt) {
      observe(params.sessionId, request);
      decide(permissions ? "runner" : "deny");
    }
    permissionDenied ??= summary;
    permissions?.close();
    followUps.close();
    failAfterGrace(new Error(permissionError));
    return { outcome: { outcome: "cancelled" as const } };
  }
  // An interrupt answers requests of the cancelled turn without a denial.
  function interruptPermission(
    params: RequestPermissionRequest,
    request: PermissionEvent,
    decide: Decide,
  ) {
    observe(params.sessionId, request);
    decide("interrupt");
    return { outcome: { outcome: "cancelled" as const } };
  }
  // Returns an allowance or the caller's answer, or nothing for a refusal.
  async function allowOrAsk(
    params: RequestPermissionRequest,
    toolCall: ToolCallUpdate,
    request: PermissionEvent,
    summary: ToolSummary,
    decide: Decide,
    requestSignal: AbortSignal,
    state: { interrupted: boolean },
  ) {
    const allowed = allowanceResponse(
      params,
      toolCall,
      request,
      summary,
      decide,
    );
    if (allowed) return allowed;
    const decision = askCaller(
      params,
      toolCall,
      request,
      summary,
      decide,
      requestSignal,
    );
    if (!decision) return;
    const optionId = await decision;
    const selected = callerResponse(params, summary, optionId, requestSignal);
    if (selected) return selected;
    // An interrupt's cancellation is not a denial of the run.
    if (state.interrupted)
      return { outcome: { outcome: "cancelled" as const } };
  }
  async function onPermissionRequest(
    params: RequestPermissionRequest,
    requestSignal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (params.sessionId === sessionId) confirmStart();
    const summary = deniedTool(params);
    const request = permissionRequest(params, summary);
    const state = { interrupted: false };
    const decide: Decide = (by, option) => {
      if (by === "interrupt") state.interrupted = true;
      decidePermission(params.sessionId, request, by, option);
    };
    if (interruption) return interruptPermission(params, request, decide);
    const { toolCall } = params;
    if (toolCall && mayAllow(params, requestSignal)) {
      const response = await allowOrAsk(
        params,
        toolCall,
        request,
        summary,
        decide,
        requestSignal,
        state,
      );
      if (response) return response;
    }
    return refusePermission(params, request, summary, decide);
  }
  // A redirect journals its turn start only once the adapter took its prompt.
  let deferredStart: ((confirmed: boolean) => void) | undefined;
  let redirectWrites = Promise.resolve();
  function confirmStart() {
    if (!finished) startDeferred(true);
  }
  // The SDK's reader takes the next wire message without waiting for the
  // handlers of the one before it. A text chunk and the prompt reply that share
  // one pipe read therefore both reach this client while the chunk still waits
  // for its handler. Count what the transport read and what the SDK dispatched,
  // so the reply can wait for the updates that precede it in wire order.
  let updatesRead = 0;
  let updatesDispatched = 0;
  function dispatchUpdate(notification: SessionNotification) {
    try {
      onSessionUpdate(notification);
    } finally {
      updatesDispatched += 1;
    }
  }
  async function settleReadUpdates() {
    // One turn of the event loop finishes the handler chains already in
    // flight. The count can stay behind for good, because a notification the
    // SDK rejects never reaches a handler, so stop once a turn made no
    // progress instead of waiting for the counts to meet.
    while (updatesDispatched < updatesRead) {
      const dispatched = updatesDispatched;
      await immediate();
      if (updatesDispatched === dispatched) return;
    }
  }
  // The SDK resolves the request asynchronously. Close capture in wire
  // order so a notification after the reply cannot extend this turn.
  async function observePromptReply(message: AnyMessage) {
    if (
      !("id" in message) ||
      "method" in message ||
      message.id !== promptRequestId ||
      !("result" in message || "error" in message)
    )
      return;
    await settleReadUpdates();
    confirmDelivery?.();
    confirmStart();
    promptRequestId = undefined;
    caller.endPrompt();
    capture = undefined;
  }
  function startDeferred(confirmed: boolean) {
    const start = deferredStart;
    deferredStart = undefined;
    start?.(confirmed);
  }
  function startTurn(prompt: NonNullable<typeof pendingPrompt>, at: string) {
    const started = journal.start(
      prompt.answersQuestionId ? "Caller answer" : prompt.text,
      prompt.messageId,
      at,
      prompt.answersQuestionId,
    );
    persist(started);
    if (queuedAt)
      persist(
        record.updateTiming({
          queueWaitMs:
            (record.times.timing?.queueWaitMs ?? 0) +
            Math.max(0, Date.parse(at) - Date.parse(queuedAt)),
        }),
      );
    firstTurnStarted = true;
    flush(true);
    pendingPrompt = undefined;
    return started;
  }
  function startReplacement(
    prompt: NonNullable<typeof pendingPrompt>,
    handoff: Reservation,
    at: string,
    confirmed: boolean,
  ) {
    if (!confirmed) {
      persist(journal.settleHeld());
      persist(interrupts.handoff(handoff, journal));
      startTurn(prompt, at);
      return;
    }
    const discarded = commitRedirect(handoff);
    const started = startTurn(prompt, at);
    const turn = journal.lastTurn;
    redirectWrites = redirectWrites
      .then(() => started)
      .then(() => redirected(handoff, turn, discarded));
    persist(redirectWrites);
  }
  async function publishDelivery(value: boolean | null, messageId?: string) {
    await journal.delivery(value, messageId);
    if (!messageId) await record.setPromptDelivered(value);
  }
  let confirmDelivery: (() => Promise<void>) | undefined;
  let deliveryPublication: Promise<void> | undefined;
  function verifyPromptConfiguration() {
    if (acceptEdits !== undefined) configuration?.verifyMode(mode);
    if (instruction === undefined && !hasSentPrompt) verifyOpeningSelection();
  }
  // Open the capture when the SDK sends the prompt. A fast adapter can
  // respond before the pipe reports a successful write.
  async function sendPrompt(
    message: Extract<AnyMessage, { method: string; id: unknown }>,
    prompt: NonNullable<typeof pendingPrompt>,
  ) {
    if (finished || permissionDenied || signal.aborted)
      throw new Error("Dispatch stopped before issuing the prompt.");
    if (prompt.handoff)
      await interrupts.queueReplacement(prompt.handoff, journal);
    await publishDelivery(null, prompt.messageId);
    if (stopped())
      throw new Error("Dispatch stopped before issuing the prompt.");
    // Configuration updates can arrive while the delivery barrier is syncing.
    try {
      verifyPromptConfiguration();
    } catch (error) {
      await publishDelivery(false, prompt.messageId);
      throw error;
    }
    deliveryPublication = undefined;
    const confirm = () => {
      deliveryPublication ??= publishDelivery(true, prompt.messageId);
      persist(deliveryPublication);
      return deliveryPublication;
    };
    confirmDelivery = confirm;
    tools.clear();
    permissionRejected = undefined;
    promptRequestId = message.id;
    hasSentPrompt = true;
    capture = prompt.capture;
    const { handoff } = prompt;
    if (handoff) {
      handoff.transmitting = true;
      const at = new Date().toISOString();
      deferredStart = (confirmed) =>
        startReplacement(prompt, handoff, at, confirmed);
    }
    await outbound.write(message);
    const published = confirm();
    if (!handoff) startTurn(prompt, new Date().toISOString());
    await published;
  }

  const connection = client()
    .onRequest("mcp/message", readMcpRequest, async ({ params, signal }) => {
      const response = await mcp.handle(params, signal);
      callerProbeReport({
        method: params.method,
        serverId: params.serverId,
        requestId: params.requestId,
        sessionId: params.sessionId,
        toolCallId: params.toolCallId,
        tool: params.method === "tools/call" ? params.params?.name : undefined,
        outcome:
          "error" in response ||
          (isRecord(response.result) && response.result.isError)
            ? "error"
            : "result",
      });
      return response;
    })
    .onNotification("session/update", ({ params }) => dispatchUpdate(params))
    .onRequest(
      "session/request_permission",
      ({ params, signal: requestSignal }) =>
        onPermissionRequest(params, requestSignal),
    )
    .connect({
      readable: transport.readable.pipeThrough(
        new TransformStream({
          async transform(message, controller) {
            if ("method" in message && message.method === "session/update")
              updatesRead += 1;
            await observePromptReply(message);
            controller.enqueue(message);
            if ("result" in message && message.id === openRequestId) {
              openRequestId = undefined;
              await sessionOpened.promise;
            }
          },
        }),
      ),
      writable: new WritableStream({
        async write(message) {
          if ("id" in message && "method" in message) {
            if (isSessionOpen(message)) openRequestId = message.id;
            if (message.method === "session/prompt" && pendingPrompt) {
              promptWrite = sendPrompt(message, pendingPrompt);
              void promptWrite.catch(fail);
              return promptWrite;
            }
          }
          await outbound.write(message);
        },
      }),
    });
  const { agent } = connection;
  const cancel = () => {
    permissions?.close();
    followUps.close();
    cancelSent = true;
    if (sessionId)
      void agent.notify("session/cancel", { sessionId }).catch(fail);
    failAfterGrace(new Error(`Interrupted (${signal.reason})`));
  };
  signal.addEventListener("abort", cancel, { once: true });
  process.stdout.on("error", fail);
  child.stdin.on("error", failTransport);
  child.stdout.on("error", failTransport);
  const onExit = async () => {
    permissions?.close();
    // A launcher can exit with its output still buffered or with a descendant
    // holding stdout open. Allow all in-flight output to drain before treating
    // an open, idle pipe as an incomplete exchange.
    let pending: Promise<void>;
    let writing: Promise<void>;
    let savingRecord: Promise<void> | undefined;
    do {
      pending = flushed;
      writing = persisted;
      savingRecord = saving;
      await Promise.all([pending, writing, savingRecord]).catch(fail);
      await delay(shutdownGrace, undefined, { ref: false });
    } while (
      !finished &&
      (pending !== flushed || writing !== persisted || savingRecord !== saving)
    );
    if (!finished)
      failTransport(
        new Error("The adapter exited before completing the ACP exchange."),
      );
  };
  if (child.exitCode !== null || child.signalCode !== null) void onExit();
  else child.once("exit", onExit);

  const acp = new GenericAcpClient(agent, dispatchState.options.mcpServers);
  async function attachSession(session: OpenedSession, id: string) {
    sessionOpened.resolve();
    followUps.compactAvailable = earlyCompact.has(id);
    earlyCompact.clear();
    const config = sessionConfiguration(
      { ...session, configOptions: session.configOptions ?? loadedOptions },
      target,
      resume?.selectionConfigIds,
    );
    configuration = config;
    if (!resume && record.selection.requested.model === "latest")
      await record.resolveLatest(config.initial.model);
    const restoringSelection =
      resume !== undefined &&
      (record.selection.requested.model !== null ||
        record.selection.requested.effort !== null);
    saving = record.attach(
      id,
      config.initial,
      config.configIds,
      restoringSelection,
      resume?.sourceSelection,
      config.effectiveMode,
    );
    await saving;
    const agentName = session.agentInfo?.name;
    if (
      (permissions || hasCommandAllowances) &&
      !claudeShellInput &&
      typeof agentName === "string"
    )
      claudeShellInput = await agentInfoHasQuirk(agentName, shellInputQuirk);
    return { config, restoringSelection };
  }
  async function configureSession(
    config: Configuration,
    restoringSelection: boolean,
  ) {
    const restore = resume !== undefined;
    const latest = !restore && requestedModel === "latest";
    record.restoringSelection = restoringSelection;
    try {
      await config.configure(agent, record.selection, report, restore, latest);
    } catch (error) {
      throw restoreError(error, restore);
    }
    record.restoringSelection = false;
    let warning: string | undefined;
    try {
      if (acceptEdits === false && !mode)
        throw new DispatchError(
          "The recorded launcher has no trusted mapping for --no-accept-edits.",
          { code: "mode_unavailable" },
        );
      if (mode && !stopped())
        warning = await config.configureMode(
          agent,
          report,
          mode,
          acceptEdits !== undefined,
        );
      if (warning) console.error(`taube: warning: ${warning}`);
    } finally {
      if (warning || record.sessionMode?.applied !== config.effectiveMode)
        await record.setMode(config.effectiveMode, warning);
    }
  }
  async function promptResult(request: Promise<{ stopReason?: StopReason }>) {
    try {
      return await request;
    } catch (error) {
      // codex-acp rejects a prompt it had not inserted when it is cancelled.
      if (cancelSent && error instanceof RequestError && error.code === -32800)
        return { stopReason: "cancelled" as const };
      throw error;
    }
  }
  // The turn of the outstanding prompt. A replacement that the adapter has
  // not confirmed yet runs as the next turn.
  function interruptibleTurn() {
    if (promptRequestId === undefined || stopped()) return null;
    if (journal.activeTurn !== null) return journal.activeTurn;
    return deferredStart ? journal.lastTurn + 1 : null;
  }
  function startInterrupt(request: InterruptRequest, messageId: string) {
    const turn = interruptibleTurn();
    if (turn === null || !sessionId) return;
    // Reserve the turn and its pending permissions before any async work.
    const reservation = interrupts.reserve(
      request,
      messageId,
      turn,
      followUps.ids(),
      permissions?.reserve() ?? [],
    );
    interruption = reservation;
    caller.reserveInterrupt(turn);
    // One deadline for the cancel and the handoff. The sender's socket allows
    // the same grace period plus time for cleanup, so the runner settles first.
    reservation.timer = setTimeout(
      () => interruptDeadline(reservation),
      request.timeoutMs,
    );
    reservation.cancelled = cancelForInterrupt(reservation, sessionId);
    return reservation;
  }
  async function cancelForInterrupt(reservation: Reservation, id: string) {
    cancelSent = true;
    try {
      await agent.notify("session/cancel", { sessionId: id });
    } catch (error) {
      fail(error);
    }
    permissions?.cancelReserved(reservation.permissionIds);
  }
  function interruptDeadline(reservation: Reservation) {
    if (!finished && interruption === reservation)
      return forceInterrupt(reservation);
    interrupts.lapse(reservation);
  }
  function forceInterrupt(reservation: Reservation) {
    if (interruption !== reservation || finished) return;
    reservation.dropped = followUps.drain().map((item) => item.messageId);
    fail(
      new InterruptTimeout(
        `Turn ${reservation.turn} ignored the interrupt for ${reservation.request.timeoutMs} ms and was stopped.`,
      ),
    );
  }
  // Ends the run after the grace period and records the lost messages.
  // The receipt waits for the final records; a failed write withholds it.
  async function forcedStop(reservation: Reservation, error: Error) {
    try {
      startDeferred(false);
      if (journal.activeTurn !== reservation.turn)
        throw new Error("The forced stop has no active journal turn.");
      journal.interrupt(interruptedBy(reservation, "forced_stop"));
      await journal.end("interrupted");
      await interrupts.discard(reservation, journal, "forced_stop");
      for (const id of reservation.dropped)
        await journal.discard(id, "forced_stop");
      await record.sample(reservation.turn, "running");
      await record.recordInterrupt(interruptEntry(reservation, "forced_stop"));
      reservation.final = {
        status: "forced_stop",
        interrupted: { turn: reservation.turn, at: reservation.at },
      };
    } catch (failure) {
      interrupts.unpersisted();
      console.error(
        `taube: could not record the forced stop: ${errorMessage(failure)}`,
      );
    }
    return {
      status: "interrupted",
      exitCode: exitCodes.interruptTimeout,
      error: error.message,
      failure: { code: "interrupt_timeout" },
    } satisfies Outcome;
  }
  // The turn ended before its cancel took effect.
  async function interruptedTurn(
    reservation: Reservation,
    stopReason: StopReason | undefined,
  ): Promise<TurnResult> {
    if (stopReason === "cancelled")
      return { done: false, stopReason, redirect: reservation };
    interruption = undefined;
    await reservation.cancelled;
    if (stopReason !== "end_turn") {
      await caller.settleInterrupt(reservation.turn, true);
      return { done: true, stopReason };
    }
    await rememberAuth(target, true, authStarted);
    // end_turn won: the message becomes an ordinary follow-up.
    const accepted = await followUps.accept(
      { type: "message", text: reservation.request.text },
      reservation.messageId,
      journal,
    );
    await caller.settleInterrupt(reservation.turn, false);
    interrupts.settle(
      reservation,
      accepted === true
        ? { status: "queued", interrupted: null }
        : notRunning(),
    );
    return { done: false, stopReason };
  }
  async function sendTurn(
    id: string,
    config: Configuration,
    text: string,
    messageId: string | undefined,
    followUp: { handoff?: Reservation; answersQuestionId?: string },
  ): Promise<TurnResult> {
    if (messageId) authStarted = new Date().toISOString();
    const { handoff, answersQuestionId } = followUp;
    if (acceptEdits !== undefined) config.verifyMode(mode);
    const turnCapture = new FinalResponseCapture();
    journal.usageModels.clear();
    cancelSent = false;
    pendingPrompt = {
      text,
      messageId,
      capture: turnCapture,
      handoff,
      answersQuestionId,
    };
    const prompt: ContentBlock[] = [{ type: "text", text }];
    if (answersQuestionId)
      prompt.push(...(await caller.promptContent(answersQuestionId)));
    const result = await promptResult(
      agent.request("session/prompt", {
        sessionId: id,
        prompt,
      }),
    );
    // A peer can finish its turn while a permission callback is outstanding.
    // An interrupt keeps the broker for the next turn.
    if (permissions?.hasPending && !interruption) permissions.close();
    await promptWrite;
    if (finished) return { done: true, stopReason: undefined };
    if (pendingPrompt)
      throw new Error("Prompt response preceded transmission.");
    return finishTurn(result, turnCapture);
  }
  async function finishTurn(
    result: { stopReason?: StopReason } | undefined,
    turnCapture: FinalResponseCapture,
  ): Promise<TurnResult> {
    journal.setStopReason(
      typeof result?.stopReason === "string" ? result.stopReason : null,
      result?.stopReason === "end_turn" ? turnCapture.response() : null,
    );
    if (signal.aborted || permissionDenied)
      return { done: true, stopReason: result?.stopReason };
    if (interruption) return interruptedTurn(interruption, result?.stopReason);
    if (result?.stopReason !== "end_turn")
      return { done: true, stopReason: result?.stopReason };
    await rememberAuth(target, true, authStarted);
    return { done: false, stopReason: result.stopReason };
  }
  // Once the adapter took the replacement prompt: links the cancelled turn,
  // discards the backlog and journals the message ahead of its turn start.
  function commitRedirect(reservation: Reservation) {
    const { turn, request } = reservation;
    persist(journal.settleHeld(interruptedBy(reservation, "redirected")));
    const removed = request.discardQueued
      ? followUps.remove(reservation.backlog)
      : [];
    for (const item of removed)
      persist(journal.discard(item.messageId, "interrupt"));
    persist(interrupts.handoff(reservation, journal));
    if (foreground)
      console.error(
        `taube: turn ${turn} interrupted by ${actorLabel(request.actor)}`,
      );
    return removed.map((item) => item.messageId);
  }
  async function redirected(
    reservation: Reservation,
    replacementTurn: number,
    discarded: string[],
  ) {
    const { turn, at } = reservation;
    reservation.journaled = "started";
    await record.recordInterrupt(interruptEntry(reservation, "redirected"));
    interrupts.settle(reservation, {
      status: "delivered",
      turn: replacementTurn,
      interrupted: { turn, at },
      discarded,
    });
  }
  // The cancel took effect: the turn's end is captured now with its model
  // evidence and worktree sample. It is written once, with the redirect link
  // when the adapter takes the interrupt's message, or without it if the
  // unconfirmed handoff ends.
  async function redirect(reservation: Reservation): Promise<TurnStep> {
    interruption = undefined;
    await reservation.cancelled;
    const { turn, request } = reservation;
    await caller.settleInterrupt(turn, true);
    await record.acknowledgeCancellation(journal.hold());
    await record.sample(turn, "running");
    if (stopped()) return { end: true, stopReason: undefined };
    queuedAt = reservation.at;
    return {
      end: false,
      text: interruptNote
        ? `${interruptNoteText}\n\n${request.text}`
        : request.text,
      messageId: reservation.messageId,
      handoff: reservation,
    };
  }
  async function selectedFollowUp(next: QueuedFollowUp): Promise<TurnStep> {
    await next.ready;
    const answersQuestionId =
      next.request.type === "message"
        ? next.request.answersQuestionId
        : undefined;
    if (answersQuestionId) await caller.wait();
    if (stopped()) return { end: true, stopReason: undefined };
    await journal.sending(next.messageId);
    if (stopped()) return { end: true, stopReason: undefined };
    queuedAt = next.queuedAt;
    return {
      end: false,
      text: followUpText(next.request),
      messageId: next.messageId,
      answersQuestionId,
    };
  }

  async function discardUnavailable(candidate: QueuedFollowUp) {
    await candidate.ready;
    if (stopped()) return;
    await journal.sending(candidate.messageId);
    if (!stopped()) await journal.discard(candidate.messageId);
  }

  async function actionableFollowUp(next?: QueuedFollowUp) {
    let candidate = next;
    while (!stopped()) {
      candidate ??= followUps.next();
      if (candidate) {
        if (candidate.request.type === "message" || followUps.compactAvailable)
          return candidate;
        await discardUnavailable(candidate);
        candidate = undefined;
        continue;
      }
      const waiting = caller.wait();
      if (!waiting) return;
      await Promise.race([waiting, followUps.changed(), failed]);
    }
  }

  async function nextFollowUp(stopReason: StopReason): Promise<TurnStep> {
    const next = followUps.next();
    if (!next && !caller.wait()) return { end: true, stopReason };
    const turn = journal.activeTurn;
    if (turn !== null) {
      await journal.end("completed");
      await record.sample(turn, "running");
    }
    const actionable = await actionableFollowUp(next);
    if (actionable) return selectedFollowUp(actionable);
    return { end: true, stopReason: stopped() ? undefined : stopReason };
  }
  async function openingPrompt(id: string) {
    if (instruction !== undefined) return instruction;
    if (stopped()) return;
    const text = await preparedPrompt({
      requestId,
      sessionId: record.id,
      native: id,
      resumed: resume !== undefined,
      verifyMode: verifyPromptConfiguration,
      signal,
    });
    if (!stopped()) return text;
  }
  function verifyOpeningSelection() {
    verifySelection(
      record.selection,
      resume !== undefined,
      workflow && target.id,
    );
  }
  async function confirmSelection(restoringSelection: boolean) {
    record.restoringSelection = restoringSelection;
    // Workflow selections must be confirmed even on the opening turn.
    verifyOpeningSelection();
    record.restoringSelection = false;
    if (restoringSelection) {
      // Later selections of this run are confirmed ones, so the prompt
      // waits until the stored record no longer marks a pending restore.
      saving = record.restored(resume?.sourceSelection);
      await saving;
    }
  }
  async function promptTurns(
    id: string,
    config: Configuration,
    restoringSelection: boolean,
  ) {
    try {
      await confirmSelection(restoringSelection);
      const opening = await openingPrompt(id);
      if (opening === undefined) return;
      let text = opening;
      let messageId: string | undefined;
      let followUp: { handoff?: Reservation; answersQuestionId?: string } = {};
      interrupts.handler = startInterrupt;
      for (;;) {
        const turn = await sendTurn(id, config, text, messageId, followUp);
        if (turn.done) return turn.stopReason;
        const next = turn.redirect
          ? await redirect(turn.redirect)
          : await nextFollowUp(turn.stopReason);
        if (next.end) return next.stopReason;
        ({ text, messageId } = next);
        followUp = next;
        writeText("\n");
      }
    } finally {
      interrupts.handler = undefined;
      // Refuse new sends before yielding after the final queue check.
      followUps.close();
      capture = undefined;
      await flushed;
    }
  }
  const advertiseCallerTools = (...args: Parameters<typeof mcp.advertise>) => {
    const servers = mcp.advertise(...args);
    void record.setCallerTools(mcp.availability()).catch(fail);
    return servers;
  };
  async function advertiseNative(
    capabilities: AgentCapabilities,
    profile: AcpRegistrationProfile,
  ) {
    const callerProfile = {
      ...dispatchState.options,
      ...profile,
      launcher: adapter.launcher,
      installedRegistryId: adapter.installedRegistryId,
      workflow: !!workflow,
      mcpCapabilities: capabilities.mcpCapabilities,
    };
    const selected = qualifiedCallerTools(callerProfile, briefText);
    if (selected.includes("ask_caller") && capacity > 0 && permissions)
      await openQuestionEndpoint(dispatchState, record.id);
    const blockingMs = canAnswerQuestion(dispatchState, capacity)
      ? qualifiedQuestionBudget(callerProfile)
      : 0;
    caller.configure(capabilities.promptCapabilities, blockingMs, false);
    return advertiseCallerTools(
      selected,
      true,
      qualifiedBriefReason(callerProfile, briefText),
    );
  }
  const run = async () => {
    await record.setCallerTools(mcp.availability());
    const session = await acp.openSession(
      cwd,
      resume?.acpSessionId,
      (capabilities, profile) => {
        callerProbeReport({
          ...profile,
          mcpCapabilities: capabilities?.mcpCapabilities,
          installedRegistryId: adapter.installedRegistryId,
          launcherSource: adapter.launcher.source,
          launcherVersion: adapter.launcher.version,
          launcherArgumentCount: adapter.launcher.args.length,
          launcherDefaultCount: Object.keys(adapter.launcher.defaults ?? {})
            .length,
          permissionMode: dispatchState.options.permissionMode ?? "deny",
          remote: !!dispatchState.options.remote,
        });
        if (capabilities?.mcpCapabilities?.acp !== true)
          return mcp.unsupported("unsupported_transport");
        if (process.env.TAUBE_TEST_CALLER_TOOLS !== "1")
          return advertiseNative(capabilities, profile);
        caller.configure(
          capabilities.promptCapabilities,
          scriptedBlockingBudget(
            adapter,
            profile.name,
            dispatchState.options.remote,
          ),
        );
        return advertiseCallerTools();
      },
      (code) => {
        callerProbeReport({ registrationRejected: code });
        mcp.unsupported("registration_failed");
      },
      instruction === undefined,
    );
    if (finished) return;
    const id = session.sessionId;
    sessionId = id;
    const { config, restoringSelection } = await attachSession(session, id);
    if (stopped()) return;
    await configureSession(config, restoringSelection);
    if (stopped()) return;
    await mcp.finishRegistration(signal);
    mcp.require(dispatchState.options.requiredCallerTools ?? []);
    if (
      Object.values(mcp.availability()).some(
        ({ state }) => state === "available",
      )
    )
      await record.initializeCallerState();
    if (record.callerTools?.brief.state === "available")
      await saveBrief(record.id, briefText);
    return promptTurns(id, config, restoringSelection);
  };
  async function closeAdapter(
    failure: unknown,
    stopReason: StopReason | undefined,
  ): Promise<AdapterExit> {
    finished = true;
    dispatchState.answer = undefined;
    await caller.close(signal.reason !== dispatchState.ownerLost).catch(fail);
    if (!(failure instanceof InterruptTimeout)) deferredStart = undefined;
    sessionOpened.resolve();
    permissions?.close();
    followUps.close();
    if (!firstTurnStarted) flush(false);
    child.off("exit", onExit);
    clearTimeout(graceTimer);
    connection.close();
    if (process.platform !== "win32") {
      child.stdin.end();
      await Promise.race([
        exited,
        delay(shutdownGrace, undefined, { ref: false }),
      ]);
    }
    const exit = { exitSignal: child.signalCode, status: child.exitCode };
    try {
      await stopAdapter(child, exited, record.id);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      await finishStderr(
        (!externalMcp || !acp.initialized) &&
          !signal.aborted &&
          !permissionDenied &&
          (!!failure || !!exit.exitSignal || !!exit.status || !stopReason),
      );
      clearTimeout(graceTimer);
      if (!chunks && signal.aborted && process.stdout.writableLength)
        process.stdout.destroy();
      process.stdout.off("error", fail);
      signal.removeEventListener("abort", cancel);
      // An ACP error can reach us before the pipe reports a successful write.
      // Settle its delivery evidence before the journal is closed.
      await promptWrite.catch(() => {});
      await deliveryPublication;
      await redirectWrites.catch(() => interrupts.unpersisted());
      await saving;
    }
    return exit;
  }

  let stopReason: StopReason | undefined;
  let failure: unknown;
  let exit: AdapterExit = { exitSignal: null, status: null };
  try {
    const start = async () => {
      if (child.pid)
        await record.adapterProcess({ pid: child.pid, pgid: child.pid });
      signal.throwIfAborted();
      return run();
    };
    stopReason = await Promise.race([start(), failed]);
  } catch (error) {
    failure = error;
  } finally {
    exit = await closeAdapter(failure, stopReason);
  }

  signal.throwIfAborted();
  if (failure instanceof InterruptTimeout && interruption)
    return forcedStop(interruption, failure);
  const rejection = stopReason === "cancelled" ? permissionRejected : undefined;
  const permissionFailure = rejection ?? permissionDenied;
  if (permissionFailure)
    return permissionOutcome(
      permissionFailure,
      !!rejection,
      permissionError,
      failure,
    );
  const disconnected = (error: unknown) => {
    // Restore diagnostics wrap the SDK or pipe error. Match that error by identity.
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    return (
      cause instanceof Error &&
      (adapterTransportErrors.has(cause) ||
        (cause === connection.signal.reason &&
          cause.message === "ACP connection closed"))
    );
  };
  const outcome = await turnOutcome(
    target,
    authStarted,
    stopReason,
    failure,
    exit,
    disconnected,
  );
  if (failure && adapter.source === "path" && !acp.initialized) {
    const diagnostic = new PathInitializationError(adapter, target, failure);
    return {
      ...outcome,
      status: "failed",
      exitCode: exitCodes.failure,
      error: diagnostic.message,
    };
  }
  return outcome;
}
