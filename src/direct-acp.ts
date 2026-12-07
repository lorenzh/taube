import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  client,
  ndJsonStream,
  RequestError,
  type SessionConfigOption,
  type StopReason,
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
import { showUpdateHint, startUpdate } from "./adapter-update.ts";
import { recordAuth } from "./auth-state.ts";
import { adapterCallerBaseline } from "./caller.ts";
import {
  CallerPermissions,
  journalSubject,
  permissionAction,
} from "./caller-permissions.ts";
import {
  type DirectOptions,
  GenericAcpClient,
  sessionConfiguration,
  verifySelection,
} from "./direct-session.ts";
import { EarlyBuffer } from "./early-buffer.ts";
import {
  FinalResponseCapture,
  isSubagentChunk,
  messageKey,
} from "./final-response.ts";
import { registerMember } from "./groups.ts";
import { registration, withAdapterStateLock } from "./install.ts";
import {
  type DispatchFailure,
  ModeError,
  PermissionTools,
  summarize,
  toolName,
} from "./permission.ts";
import { openPermissionChannel } from "./permission-channel.ts";
import { readPrompt } from "./prompt.ts";
import { agentInfoHasQuirk, targetTaubeFields } from "./registry-overlay.ts";
import {
  noResultFile,
  resultFileFailure,
  writeResultFile,
} from "./result-file.ts";
import { type FollowUp, openSessionChannel } from "./session-channel.ts";
import {
  enterQueue,
  type QueuePosition,
  QueueTimeout,
  sessionLimits,
} from "./session-queue.ts";
import { initialSelection, type Selection, startSession } from "./sessions.ts";
import type { Target } from "./targets.ts";
import { readLatestTurnText } from "./turn-history.ts";
import { openTurnJournal } from "./turn-journal.ts";

import {
  createWorktree,
  freshWorktree,
  ownsWorktree,
  planWorktree,
  type Worktree,
  withWorktreeLock,
} from "./worktree.ts";

type SessionHandle = Awaited<ReturnType<typeof startSession>>;
type TurnJournal = Awaited<ReturnType<typeof openTurnJournal>>;
type Outcome = {
  status: "completed" | "failed" | "interrupted";
  exitCode: number;
  error: string | null;
  failure?: DispatchFailure;
};

import {
  type Observation,
  permissionDecision,
  permissionRequest,
} from "./turn-events.ts";

class FollowUpQueue {
  compactAvailable = false;
  private pending:
    | {
        request: FollowUp;
        messageId: string;
        queuedAt: string;
        ready: Promise<void>;
      }[]
    | null = [];

  async accept(request: FollowUp, messageId: string, journal: TurnJournal) {
    if (!this.pending || this.pending.length >= 16) return false;
    if (request.type === "compact" && !this.compactAvailable)
      return "unsupported" as const;
    // Reserve the slot before yielding. Concurrent sends keep their arrival
    // order even when their journal writes share a flush.
    const queuedAt = new Date().toISOString();
    const ready = journal.queue(
      messageId,
      request.type === "message" ? request.text : "/compact",
      queuedAt,
    );
    this.pending.push({ request, messageId, ready, queuedAt });
    await ready;
    return true;
  }

  get closed() {
    return this.pending === null;
  }

  next() {
    return this.pending?.shift();
  }

  close() {
    this.pending = null;
  }
}

function signalOutcome(signal: NodeJS.Signals): Outcome {
  return {
    status: "interrupted",
    exitCode: 128 + constants.signals[signal],
    error: `interrupted (${signal})`,
  };
}

async function rememberAuth(target: Target, authenticated: boolean) {
  try {
    await recordAuth(
      target.id,
      authenticated ? "authenticated" : "unauthenticated",
      "dispatch",
    );
  } catch (error) {
    console.error(
      "taube: could not update auth cache:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function runDirectAcp(
  target: Target,
  options: DirectOptions,
  onRegistered?: (
    sessionId: string,
    worktree?: Worktree,
    queue?: QueuePosition,
  ) => Promise<void>,
): Promise<number> {
  const controller = new AbortController();
  const requestedStop = new Error("Interrupted by session stop request.");
  const ownerLost: Outcome = {
    status: "interrupted",
    exitCode: 130,
    error: "Interrupted because the runner lost its session record.",
    failure: { code: "owner_lost" },
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const onSignal = (signal: NodeJS.Signals) => controller.abort(signal);
  for (const signal of signals) process.on(signal, onSignal);
  const followUps = new FollowUpQueue();
  const journalReady = Promise.withResolvers<TurnJournal | undefined>();
  const selection = initialSelection(options);
  let channel: Awaited<ReturnType<typeof openSessionChannel>> | undefined;
  const permissions =
    options.permissionMode === "caller" ? new CallerPermissions() : undefined;
  let permissionChannel:
    | Awaited<ReturnType<typeof openPermissionChannel>>
    | undefined;
  let record: SessionHandle | undefined;
  let journal: TurnJournal | undefined;
  let resumeLock: { close(): void } | undefined;
  let queue: Awaited<ReturnType<typeof enterQueue>> | undefined;
  let admitted = false;
  let registered = false;
  const chunks: string[] | undefined =
    options.output === "json" ? [] : undefined;
  let outcome: Outcome;
  try {
    const originalCwd = resolve(options.cwd ?? ".");
    let cwd = originalCwd;
    const instruction = await readPrompt(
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
    const limits = await sessionLimits(target, options.queueTimeoutMs);
    const id = options.memberId ?? randomUUID();
    try {
      channel = await openSessionChannel(id, async (request, messageId) => {
        const writer = await journalReady.promise;
        if (!writer || controller.signal.aborted || followUps.closed)
          return false;
        if (request.type === "stop") {
          followUps.close();
          controller.abort(requestedStop);
          return true;
        }
        if (queue && !admitted) return false;
        return followUps.accept(request, messageId, writer);
      });
    } catch {
      // The ACP connection can still serve the initial prompt without local IPC.
      console.error(
        "taube: local IPC unavailable. This dispatch cannot accept follow-up messages.",
      );
    }
    controller.signal.throwIfAborted();
    const plan =
      options.worktree === undefined
        ? undefined
        : await planWorktree(
            cwd,
            options.worktree,
            options.requestId,
            id,
            options.worktreeBase,
            options.worktreeSnapshot,
          );
    const tree =
      plan?.tree ??
      (options.resume?.worktree && freshWorktree(options.resume.worktree));
    if (plan) cwd = plan.cwd;
    const prepare = async () => {
      if (options.resume && tree && !(await ownsWorktree(tree, true)))
        throw new Error(
          `Worktree ${tree.path} of session ${options.resume.sourceId} no longer exists.`,
        );
      if (options.resume) {
        const { acquireResume } = await import("./session-resume.ts");
        resumeLock = await acquireResume(
          target.registryId ?? target.id,
          cwd,
          options.dispatcher ?? null,
          options.resume,
        );
      }
      const current =
        target.registryId && !options.resume
          ? await registration(target.registryId)
          : undefined;
      const adapter = await resolveAdapter(
        current ? { ...target, installation: current.installation } : target,
        originalCwd,
        {
          signal: controller.signal,
          recorded: options.resume?.launcher,
          // Registry dispatch already owns the adapter state lock here.
          lock: target.registryId ? (_id, operation) => operation() : undefined,
        },
      );
      controller.signal.throwIfAborted();
      const publish = () =>
        startSession(target.id, cwd, options.dispatcher ?? null, id, {
          group: options.group,
          queued: !!limits,
          worktree: tree,
          launcher: adapter.launcher,
          targetId: target.registryId,
          requestId: options.requestId,
          requestIdScope: options.requestIdScope,
          resumedFromSessionId: options.resume?.sourceId,
          permissionMode: options.permissionMode,
          allowances: options.allowances,
          selection,
          caller: options.caller,
          dispatcherCwd: options.dispatcherCwd,
          dispatcherProject: options.dispatcherProject,
          onFenced: () => controller.abort(ownerLost),
        });
      const handle =
        options.memberId && options.group
          ? await registerMember(
              options.group,
              options.dispatcher ?? null,
              publish,
            )
          : await publish();
      record = handle;
      if (plan) await createWorktree(plan.tree, plan.common);
      return { adapter, handle };
    };
    const register = () =>
      tree ? withWorktreeLock(tree.path, prepare) : prepare();
    const { adapter, handle } = target.registryId
      ? await withAdapterStateLock(
          target.registryId,
          register,
          controller.signal,
        )
      : await register();
    record = handle;
    if (limits)
      queue = await enterQueue(
        id,
        handle.owner,
        limits,
        options.reservedQueueSeq,
      );
    journal = await openTurnJournal(id);
    journalReady.resolve(journal);
    if (onRegistered) {
      controller.signal.throwIfAborted();
      await onRegistered(id, record.worktree, queue?.position);
      registered = true;
    }
    if (queue) {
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
    admitted = true;
    if (permissions)
      permissionChannel = await openPermissionChannel(
        id,
        options.caller,
        options.dispatcher ?? null,
        permissions,
      );
    outcome = await runAdapter(
      target,
      adapter,
      instruction,
      cwd,
      record,
      controller.signal,
      chunks,
      followUps,
      journal,
      options,
      !onRegistered,
      queue,
      permissions,
    );
  } catch (error) {
    outcome = {
      status: "failed",
      exitCode: 1,
      failure:
        error instanceof QueueTimeout
          ? { code: "queue_timeout" }
          : error instanceof ModeError
            ? error.failure
            : undefined,
      error:
        (error instanceof Error ? error.message : String(error)) ||
        "Dispatch failed.",
    };
  } finally {
    followUps.close();
    journalReady.resolve(undefined);
    try {
      await Promise.all([permissionChannel?.close(), channel?.close()]);
    } catch (error) {
      console.error(
        "taube: could not close the session channel:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  try {
    if (controller.signal.reason === ownerLost) outcome = ownerLost;
    else if (controller.signal.reason === requestedStop)
      outcome = {
        status: "interrupted",
        exitCode: 130,
        error: requestedStop.message,
      };
    else if (controller.signal.aborted)
      outcome = signalOutcome(controller.signal.reason);
    try {
      const lastTurn = journal?.activeTurn;
      await journal?.close(outcome.status);
      if (lastTurn != null) await record?.sample(lastTurn, "running");
    } catch (error) {
      const message = `could not finish turn journal: ${error instanceof Error ? error.message : String(error)}`;
      if (outcome.exitCode === 0)
        outcome = { status: "failed", exitCode: 1, error: message };
      else console.error(`taube: ${message}`);
    }
    let file = noResultFile;
    if (options.resultFile && record) {
      try {
        const turn = await readLatestTurnText(record.id, true, true);
        file = await writeResultFile(
          options.resultFile,
          turn,
          !!options.memberId,
        );
      } catch (error) {
        file = resultFileFailure(options.resultFile, error);
      }
    }
    const modelReport = journal?.usageModels.report() ?? {
      reportedModelSource: "unavailable" as const,
    };
    try {
      await record?.sample(null, outcome.status);
      await record?.finish(outcome.status, outcome.exitCode, {
        error: outcome.error,
        failure: outcome.failure,
        ...modelReport,
        ...file,
        restoreFailed:
          (outcome.status !== "completed" && record.restoringSelection) ||
          undefined,
      });
    } catch (error) {
      const message = `could not finish session record: ${error instanceof Error ? error.message : String(error)}`;
      if (outcome.exitCode === 0)
        outcome = { status: "failed", exitCode: 1, error: message };
      else console.error(`taube: ${message}`);
    }
    // The final write can itself discover that a reader closed the record.
    if (controller.signal.reason === ownerLost) outcome = ownerLost;
    if (onRegistered && !registered)
      throw new Error(outcome.error ?? "Dispatch registration failed.");
    if (outcome.error) {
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
    if (file.resultFileError && (onRegistered || outcome.exitCode === 0))
      outcome = { ...outcome, exitCode: 1 };
    if (chunks)
      console.log(
        JSON.stringify({
          target: target.id,
          sessionId: record?.id ?? null,
          requestId: options.requestId,
          resumedFromSessionId: options.resume?.sourceId,
          acpSessionId: record?.acpSessionId ?? null,
          selection: record?.selection ?? selection,
          worktree: record?.worktree,
          ...record?.times,
          ...outcome,
          ...file,
          text: chunks.join(""),
          ...modelReport,
          finalResponse:
            outcome.status === "completed" ? journal?.finalResponse : undefined,
        }),
      );
  } finally {
    resumeLock?.close();
    await queue?.close();
    for (const signal of signals) process.off(signal, onSignal);
  }
  return outcome.exitCode;
}

async function runAdapter(
  target: Target,
  adapter: Adapter,
  instruction: string,
  cwd: string,
  record: SessionHandle,
  signal: AbortSignal,
  chunks: string[] | undefined,
  followUps: FollowUpQueue,
  journal: TurnJournal,
  {
    acceptEdits,
    resume,
    allowances = [],
  }: Pick<DirectOptions, "acceptEdits" | "resume" | "allowances">,
  foreground: boolean,
  queue: Awaited<ReturnType<typeof enterQueue>> | undefined,
  permissions?: CallerPermissions,
): Promise<Outcome> {
  signal.throwIfAborted();
  await record.adapterProcess("starting");
  signal.throwIfAborted();
  const { promise: failed, reject: fail } = Promise.withResolvers<never>();
  void failed.catch(() => {});
  function launch() {
    const spawned = spawnAdapter(adapter, cwd, {
      ...adapter.env,
      TAUBE_DISPATCHER: record.id,
      ...(process.platform === "linux" && { TAUBE_PROCESS_OWNER: record.id }),
      TAUBE_INHERITED_CALLER_SIGNALS: adapterCallerBaseline(adapter.env),
    });
    const { child } = spawned;
    const exited = new Promise<void>((done) => {
      child.once("exit", () => done());
      child.once("error", (error) => {
        fail(error);
        done();
      });
    });
    return { ...spawned, exited };
  }
  let spawned: ReturnType<typeof launch> | undefined;
  try {
    await record.checkedWrite(async () => {
      await queue?.mark("starting");
      signal.throwIfAborted();
      spawned = launch();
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
  const { child, finishStderr, exited } = spawned;
  if (
    target.registryId &&
    ["managed", "registry-install", "npx"].includes(adapter.source)
  ) {
    void startUpdate(target.registryId, adapter.source === "npx").catch(
      (error) => {
        console.error(
          `taube: update ${target.registryId}: ${(error as Error).message}`,
        );
      },
    );
  }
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
  let configuration: ReturnType<typeof sessionConfiguration> | undefined;
  let finished = false;
  let saving: Promise<void> | undefined;
  const report = async (confirmed: Selection["confirmed"]) => {
    if (!finished) {
      const at = new Date().toISOString();
      const from = record.selection.confirmed;
      const model =
        from.model !== confirmed.model
          ? { from: from.model, to: confirmed.model }
          : undefined;
      const effort =
        from.effort !== confirmed.effort
          ? { from: from.effort, to: confirmed.effort }
          : undefined;
      if (firstTurnStarted && sessionId && (model || effort))
        observe(sessionId, { type: "selection", at, model, effort });
      saving = record.confirm(confirmed, configuration?.configIds, at);
      await saving;
    }
  };
  const hasCommandAllowances = allowances.some((spec) =>
    spec.startsWith("execute:"),
  );
  const tools = new PermissionTools(!!permissions, allowances.length > 0);
  const shellInputQuirk = "claude-shell-input";
  let claudeShellInput =
    targetTaubeFields(target)?.quirks?.includes(shellInputQuirk) ?? false;
  let permissionDenied: ReturnType<PermissionTools["denied"]> | undefined;
  let permissionRejected: ReturnType<PermissionTools["denied"]> | undefined;
  const permissionError = permissions
    ? "The ACP permission request was cancelled."
    : "The adapter requested permission during a non-interactive dispatch.";
  let graceTimer: NodeJS.Timeout | undefined;
  const failAfterGrace = (reason: Error) => {
    graceTimer ??= setTimeout(() => fail(reason), shutdownGrace);
  };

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
  function writeEvent(event: Observation, inTurn: boolean) {
    const result = journal.observe(event);
    if (result) {
      persist(result.write);
      const earliest = record.times.timing?.firstOutputAt;
      if (inTurn && result.firstOutput && (!earliest || event.at < earliest))
        persist(record.updateTiming({ firstOutputAt: event.at }));
    }
  }
  function observe(id: string, event: Observation) {
    if (sessionId !== undefined && id !== sessionId) return;
    if (capture && !pendingPrompt) writeEvent(event, true);
    else if (!firstTurnStarted || pendingPrompt || event.type === "selection")
      early.push(id, event);
  }
  function flush(inTurn: boolean) {
    early.flush(
      sessionId,
      (event) => {
        if (inTurn || event.type !== "selection") writeEvent(event, inTurn);
      },
      (count) => persist(journal.omit(count)),
      journal.rememberOmission,
    );
  }
  let pendingSince: number | undefined;
  let firstTurnStarted = false;
  let pendingPrompt:
    | {
        text: string;
        messageId?: string;
        capture: FinalResponseCapture;
      }
    | undefined;
  let promptWrite = Promise.resolve();
  const writeText = (chunk: string) => {
    if (chunks) {
      chunks.push(chunk);
      return;
    }
    flushed = new Promise<void>((done) => {
      process.stdout.write(chunk, (error) => {
        if (error) fail(error);
        done();
      });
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
  const connection = client()
    .onNotification("session/update", ({ params }) => {
      const { update } = params;
      if (
        finished ||
        (sessionId !== undefined && params.sessionId !== sessionId)
      )
        return;
      if (
        update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update"
      ) {
        tools.update(
          params.sessionId,
          update,
          update.sessionUpdate === "tool_call",
        );
        if (sessionId !== undefined) {
          const { toolKind = "other", toolTitle } = summarize(update);
          const name = toolName(update) ?? undefined;
          observe(sessionId, {
            type: "tool",
            at: new Date().toISOString(),
            initial: update.sessionUpdate === "tool_call",
            toolCallId: update.toolCallId,
            kind: toolKind,
            status: update.status,
            title: journalSubject(
              update,
              toolKind,
              name ?? toolTitle ?? toolKind,
            ).title,
            toolName: name,
          });
        }
        return;
      }
      if (update.sessionUpdate === "available_commands_update") {
        const available =
          Array.isArray(update.availableCommands) &&
          update.availableCommands.some(
            (command) => command?.name === "compact",
          );
        if (sessionId !== undefined) followUps.compactAvailable = available;
        else if (available) earlyCompact.add(params.sessionId);
        else earlyCompact.delete(params.sessionId);
        return;
      }
      if (
        sessionId === undefined &&
        params.sessionId === resume?.acpSessionId &&
        update.sessionUpdate === "config_option_update"
      ) {
        loadedOptions = update.configOptions;
      }
      if (sessionId === undefined) return;
      if (update.sessionUpdate === "current_mode_update") {
        configuration?.modeChanged(update.currentModeId);
        return;
      }
      if (update.sessionUpdate === "usage_update") {
        if (capture) journal.usageModels.observe(update._meta);
        const write = record.reportContextWindow(update);
        if (write) {
          saving = write;
          void write.catch(fail);
        }
        return;
      }
      if (configuration && update.sessionUpdate === "config_option_update") {
        void report(configuration.applyOptions(update.configOptions)).catch(
          fail,
        );
        return;
      }
      if (update.sessionUpdate === "agent_message_chunk") {
        capture?.add(update);
        if (update.content.type !== "text") return;
        const { text } = update.content;
        if (capture) writeText(text);
        if (isSubagentChunk(update)) return;
        const key = messageKey(update);
        observe(params.sessionId, {
          type: "text",
          text,
          messageKey: key,
          at: new Date().toISOString(),
        });
      }
    })
    .onRequest(
      "session/request_permission",
      async ({ params, signal: requestSignal }) => {
        const summary = params.toolCall
          ? tools.denied(params.sessionId, params.toolCall)
          : {};
        const request = permissionRequest(params, summary);
        const decide = (
          by: Parameters<typeof permissionDecision>[1],
          option?: string,
        ) => {
          const event = permissionDecision(
            request,
            by === "adapter" && connection.signal.aborted ? "runner" : by,
            option,
          );
          if (request.expiresAt && !pendingPrompt && firstTurnStarted)
            writeEvent(event, true);
          else observe(params.sessionId, event);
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
        };
        if (
          capture &&
          !requestSignal.aborted &&
          !connection.signal.aborted &&
          params.toolCall &&
          params.sessionId === sessionId &&
          !finished &&
          !signal.aborted &&
          !permissionDenied
        ) {
          const option = request.options.find(
            (option) => option.kind === "allow_once",
          );
          const allowance =
            option &&
            request.options.filter((o) => o.optionId === option.optionId)
              .length === 1 &&
            tools.matchingAllowance(
              allowances,
              params.sessionId,
              params.toolCall,
              summary.toolKind,
              claudeShellInput,
              cwd,
            );
          if (allowance && option) {
            request.allowance = allowance;
            decide("allowance", option.optionId);
            return {
              outcome: { outcome: "selected", optionId: option.optionId },
            };
          }
          const decision = permissions?.request(
            tools.describe(
              params.sessionId,
              params.toolCall,
              summary.toolKind ?? "other",
            ),
            params.options,
            requestSignal,
            permissionAction(
              { ...params.toolCall, kind: summary.toolKind },
              claudeShellInput,
            ),
            request.requestId,
            {
              admitted(expiresAt) {
                request.expiresAt = expiresAt;
                pendingSince ??= Date.parse(request.at);
                observe(params.sessionId, request);
              },
              decided: decide,
            },
          );
          if (decision && permissions) {
            if (foreground)
              console.error(
                `taube: permission pending. Run: taube sessions permissions ${record.id}`,
              );
            const pending = record.setPermissionPending(true);
            if (pending) persist(pending);
            const optionId = await decision;
            const settled = record.setPermissionPending(permissions.hasPending);
            if (settled) persist(settled);
            if (
              optionId !== undefined &&
              !finished &&
              !signal.aborted &&
              !requestSignal.aborted &&
              !permissionDenied
            ) {
              const kind = params.options.find(
                (option) => option.optionId === optionId,
              )?.kind;
              if (kind === "reject_once" || kind === "reject_always")
                permissionRejected = summary;
              return { outcome: { outcome: "selected", optionId } };
            }
          }
        }
        if (!request.expiresAt) {
          observe(params.sessionId, request);
          decide(permissions ? "runner" : "deny");
        }
        permissionDenied ??= summary;
        permissions?.close();
        followUps.close();
        failAfterGrace(new Error(permissionError));
        return { outcome: { outcome: "cancelled" } };
      },
    )
    .connect({
      readable: transport.readable.pipeThrough(
        new TransformStream({
          async transform(message, controller) {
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
          if (
            "method" in message &&
            "id" in message &&
            (message.method === "session/new" ||
              message.method === "session/load" ||
              message.method === "session/resume")
          )
            openRequestId = message.id;
          const prompt =
            "method" in message && message.method === "session/prompt"
              ? pendingPrompt
              : undefined;
          if (!prompt) return outbound.write(message);
          promptWrite = (async () => {
            if (finished || permissionDenied || signal.aborted)
              throw new Error("Dispatch stopped before issuing the prompt.");
            if (acceptEdits) configuration?.verifyAcceptEdits();
            tools.clear();
            permissionRejected = undefined;
            capture = prompt.capture;
            await outbound.write(message);
            const startedAt = new Date().toISOString();
            persist(journal.start(prompt.text, prompt.messageId, startedAt));
            if (queuedAt)
              persist(
                record.updateTiming({
                  queueWaitMs:
                    (record.times.timing?.queueWaitMs ?? 0) +
                    Math.max(0, Date.parse(startedAt) - Date.parse(queuedAt)),
                }),
              );
            firstTurnStarted = true;
            flush(true);
            pendingPrompt = undefined;
          })();
          await promptWrite;
        },
      }),
    });
  const { agent } = connection;
  const cancel = () => {
    permissions?.close();
    followUps.close();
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

  const acp = new GenericAcpClient(agent);
  const run = async () => {
    const session = await acp.openSession(cwd, resume?.acpSessionId);
    if (finished) return;
    sessionId = session.sessionId;
    sessionOpened.resolve();
    followUps.compactAvailable = earlyCompact.has(sessionId);
    earlyCompact.clear();
    configuration = sessionConfiguration(
      { ...session, configOptions: session.configOptions ?? loadedOptions },
      target,
      resume?.selectionConfigIds,
    );
    const restore = resume !== undefined;
    const restoringSelection =
      restore &&
      (record.selection.requested.model !== null ||
        record.selection.requested.effort !== null);
    saving = record.attach(
      sessionId,
      configuration.initial,
      configuration.configIds,
      restoringSelection,
      resume?.sourceSelection,
    );
    await saving;
    const agentName = session.agentInfo?.name;
    if (
      (permissions || hasCommandAllowances) &&
      !claudeShellInput &&
      typeof agentName === "string"
    )
      claudeShellInput = await agentInfoHasQuirk(agentName, shellInputQuirk);
    if (finished || signal.aborted || permissionDenied) return;
    record.restoringSelection = restoringSelection;
    try {
      await configuration.configure(agent, record.selection, report, restore);
    } catch (error) {
      if (!restore || (error instanceof RequestError && error.code === -32000))
        throw error;
      throw new Error(
        `Could not restore the source selection: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    record.restoringSelection = false;
    if (acceptEdits && !finished && !signal.aborted && !permissionDenied)
      await configuration.configureAcceptEdits(agent, report);
    if (finished || signal.aborted || permissionDenied) return;
    let prompt = instruction;
    let messageId: string | undefined;
    try {
      record.restoringSelection = restoringSelection;
      verifySelection(record.selection, restore);
      record.restoringSelection = false;
      if (restoringSelection) {
        // Later selections of this run are confirmed ones, so the prompt
        // waits until the stored record no longer marks a pending restore.
        saving = record.restored(resume?.sourceSelection);
        await saving;
      }
      for (;;) {
        if (acceptEdits) configuration.verifyAcceptEdits();
        const turnCapture = new FinalResponseCapture();
        journal.usageModels.clear();
        pendingPrompt = {
          text: prompt,
          messageId,
          capture: turnCapture,
        };
        const result = await agent.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: prompt }],
        });
        capture = undefined;
        // A peer can finish its turn while a permission callback is outstanding.
        if (permissions?.hasPending) permissions.close();
        await promptWrite;
        if (finished) return;
        if (pendingPrompt)
          throw new Error("Prompt response preceded transmission.");
        journal.setStopReason(
          typeof result?.stopReason === "string" ? result.stopReason : null,
          result?.stopReason === "end_turn" ? turnCapture.response() : null,
        );
        if (
          result?.stopReason !== "end_turn" ||
          signal.aborted ||
          permissionDenied
        )
          return result?.stopReason;
        await rememberAuth(target, true);
        let next = followUps.next();
        if (next === undefined) return result.stopReason;
        const turn = journal.activeTurn;
        await journal.end("completed");
        if (turn !== null) await record.sample(turn, "running");
        for (;;) {
          await next.ready;
          if (finished || signal.aborted || permissionDenied) return;
          await journal.sending(next.messageId);
          if (finished || signal.aborted || permissionDenied) return;
          if (next.request.type === "message" || followUps.compactAvailable) {
            prompt =
              next.request.type === "message" ? next.request.text : "/compact";
            messageId = next.messageId;
            queuedAt = next.queuedAt;
            break;
          }
          // A command can disappear while this item waits behind another turn.
          await journal.discard(next.messageId);
          next = followUps.next();
          if (next === undefined) return result.stopReason;
        }
        writeText("\n");
      }
    } finally {
      // Refuse new sends before yielding after the final queue check.
      followUps.close();
      capture = undefined;
      await flushed;
    }
  };

  let stopReason: StopReason | undefined;
  let failure: unknown;
  let exitSignal: NodeJS.Signals | null = null;
  let status: number | null = null;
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
    finished = true;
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
    exitSignal = child.signalCode;
    status = child.exitCode;
    try {
      await stopAdapter(child, exited, record.id);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      await finishStderr(
        !signal.aborted &&
          !permissionDenied &&
          (!!failure || !!exitSignal || !!status || !stopReason),
      );
      clearTimeout(graceTimer);
      if (!chunks && signal.aborted && process.stdout.writableLength)
        process.stdout.destroy();
      process.stdout.off("error", fail);
      signal.removeEventListener("abort", cancel);
      // An ACP error can reach us before the pipe reports a successful write.
      // Settle its delivery evidence before the journal is closed.
      await promptWrite.catch(() => {});
      await saving;
    }
  }

  signal.throwIfAborted();
  const rejection = stopReason === "cancelled" ? permissionRejected : undefined;
  const permissionFailure = rejection ?? permissionDenied;
  if (permissionFailure) {
    const tool = [permissionFailure.toolKind, permissionFailure.toolTitle]
      .filter(Boolean)
      .join(" / ");
    const reason = rejection
      ? "The caller rejected the ACP permission request."
      : permissionError;
    return {
      status: "failed",
      exitCode: 1,
      error: `${reason}${tool ? ` Tool: ${tool}.` : ""}${rejection ? "" : " Use --allow KIND[:PATTERN] or --permission-mode caller."}`,
      failure: {
        code: rejection ? "permission_rejected" : "permission_required",
        ...permissionFailure,
        acpErrorCode:
          failure instanceof RequestError && Number.isSafeInteger(failure.code)
            ? failure.code
            : undefined,
      },
    };
  }
  if (failure && adapter.source === "path" && !acp.initialized)
    throw new PathInitializationError(adapter, target, failure);
  // Node also uses negative errno values when the child could not start.
  const failedExitCode = status !== null && status > 0 ? status : undefined;
  if (failure instanceof RequestError && failure.code === -32000) {
    await rememberAuth(target, false);
    return {
      status: "failed",
      exitCode: failedExitCode ?? 1,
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
  if (failedExitCode !== undefined && !completed) {
    // Restore errors wrap the original cause. The SDK's EOF error is also
    // stored on its signal, so an RPC reply with the same text still counts.
    const cause =
      failure instanceof Error ? (failure.cause ?? failure) : failure;
    const disconnected =
      cause instanceof Error &&
      (adapterTransportErrors.has(cause) ||
        (cause === connection.signal.reason &&
          cause.message === "ACP connection closed"));
    const message =
      failure instanceof Error ? failure.message : String(failure ?? "");
    return {
      status: "failed",
      exitCode: failedExitCode,
      error:
        (!disconnected && message) ||
        `adapter exited with status ${failedExitCode}`,
      failure: failure instanceof ModeError ? failure.failure : undefined,
    };
  }
  if (failure instanceof ModeError) throw failure;
  if (exitSignal) return signalOutcome(exitSignal);
  if (failure) throw failure;
  if (!stopReason)
    throw new Error("The adapter returned an incomplete prompt response.");
  if (stopReason !== "end_turn") {
    const cancelled = stopReason === "cancelled";
    return {
      status: cancelled ? "interrupted" : "failed",
      exitCode: cancelled ? 130 : 1,
      error: `target stopped with ${stopReason}`,
    };
  }
  return { status: "completed", exitCode: 0, error: null };
}
