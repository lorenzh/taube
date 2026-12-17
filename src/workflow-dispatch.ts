import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { taubeChildEnv } from "./home.ts";
import { listSessions } from "./sessions.ts";
import { isRecord } from "./shared/record.ts";
import { readAttemptTurn } from "./turn-history.ts";
import type { CheckedMode } from "./workflow/modes.ts";
import type { WorktreeClaim } from "./workflow-claims.ts";
import { type Fields, fields } from "./workflow-format.ts";
import { DispatchChild, type RunLifecycle } from "./workflow-lifecycle.ts";
import type { CheckoutIdentity } from "./worktree.ts";
export type WorkflowTurn = {
  checkedMode?: CheckedMode;
  expectedTree?: CheckoutIdentity;
  claim?: WorktreeClaim;
  runId: string;
  requestId: string;
  step: string;
  depth: number;
  cwd: string;
  worktree?: string;
  base?: string;
  sessionId?: string;
  target: string;
  model?: string;
  effort?: string;
  caller?: { host: string; conversationId: string };
  callerPermissions?: boolean;
  edits: boolean;
  prompt: string;
};
function childArgs(turn: WorkflowTurn) {
  const selector = turn.sessionId
    ? ["--session", turn.sessionId]
    : [turn.target, "--cwd", turn.cwd];
  if (!turn.sessionId && turn.model) selector.push(`--model=${turn.model}`);
  if (!turn.sessionId && turn.effort) selector.push(`--effort=${turn.effort}`);
  return [
    "dispatch",
    ...selector,
    ...(turn.worktree && turn.base
      ? ["--worktree", turn.worktree, "--worktree-base", turn.base]
      : []),
    "--dispatcher",
    turn.runId,
    "--request-id",
    turn.requestId,
    ...(turn.caller
      ? [
          "--caller-harness",
          turn.caller.host,
          "--caller-session-id",
          turn.caller.conversationId,
        ]
      : []),
    "--output",
    "json",
    "--installed-only",
    "--permission-mode",
    turn.callerPermissions ? "caller" : "deny",
    "--no-allow",
    turn.edits ? "--accept-edits" : "--no-accept-edits",
  ];
}
export async function dispatchTurn(
  turn: WorkflowTurn,
  lifecycle: RunLifecycle,
  signal: AbortSignal,
  evidence?: (data: Record<string, unknown>) => void,
  pending?: (requestId: string, sessionId?: string) => void,
) {
  const child = spawn(process.execPath, [process.argv[1], ...childArgs(turn)], {
    cwd: turn.cwd,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    env: {
      ...taubeChildEnv(),
      TAUBE_WORKFLOW_STEP: turn.step,
      ...(turn.checkedMode && {
        TAUBE_WORKFLOW_MODE: JSON.stringify(turn.checkedMode),
      }),
      ...(turn.claim && { TAUBE_WORKFLOW_CLAIM: JSON.stringify(turn.claim) }),
      ...(turn.expectedTree && {
        TAUBE_WORKFLOW_CHECKOUT: JSON.stringify(turn.expectedTree),
      }),
      TAUBE_WORKFLOW_ATTEMPT_OWNER: `${turn.runId}/${turn.requestId}`,
      TAUBE_WORKFLOW_DEPTH: String(turn.depth),
      TAUBE_WORKFLOW_PROCESS_OWNER: turn.runId,
    },
  }) as ChildProcessWithoutNullStreams;
  child.on("message", (message) => {
    if (!isRecord(message)) return;
    try {
      if (typeof message.permissionPending === "string")
        pending?.(message.permissionPending);
      if (
        typeof message.questionPending === "string" &&
        typeof message.sessionId === "string"
      )
        pending?.(message.questionPending, message.sessionId);
    } catch (error) {
      lifecycle.stop(error instanceof Error ? error : Error(String(error)));
    }
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  // An installed-only preflight can finish before reading stdin.
  child.stdin.on("error", () => {});
  child.stdin.end(turn.prompt);
  const owned = new DispatchChild(
    child,
    `TAUBE_WORKFLOW_ATTEMPT_OWNER=${turn.runId}/${turn.requestId}`,
  );
  lifecycle.children.add(owned);
  const interrupt = () => owned.interrupt();
  signal.addEventListener("abort", interrupt, { once: true });
  let completed = false;
  try {
    const [code, out, err] = await Promise.all([
      closed,
      text(child.stdout),
      text(child.stderr),
    ]);
    const receipt = receiptEvidence(code, out);
    if (receipt.status !== "completed") evidence?.(receipt);
    signal.throwIfAborted();
    const reply = await checkedDispatchReply(turn, code, out, err).catch(
      (error) => {
        if (error instanceof TerminalFailure && receipt.status === "completed")
          evidence?.({
            ...receipt,
            status: "failed",
            reply: undefined,
            failure: { code: error.code },
          });
        throw error;
      },
    );
    evidence?.({ ...receipt, reply: reply.reply });
    completed = true;
    return reply;
  } finally {
    await closed.catch(() => {});
    signal.removeEventListener("abort", interrupt);
    await owned.finish(!completed);
    lifecycle.children.delete(owned);
  }
}

async function checkedDispatchReply(
  turn: WorkflowTurn,
  code: number | null,
  out: string,
  err: string,
) {
  const hasCallerHistory = out.trim() && JSON.parse(out).eventWatermark > 0;
  const result = terminalReply(code, out, err, !!hasCallerHistory);
  const selected = hasCallerHistory
    ? await verifyCorrelatedReply(turn, result)
    : result;
  if (typeof selected.reply !== "string")
    throw Error("Dispatch returned no reply.");
  return selected;
}

async function verifyCorrelatedReply(
  turn: WorkflowTurn,
  result: ReturnType<typeof terminalReply>,
) {
  const session = (await listSessions()).find((s) => s.id === result.sessionId);
  if (
    !session?.eventWatermark ||
    session.dispatcher !== turn.runId ||
    session.requestId !== turn.requestId ||
    session.acpSessionId !== result.native
  )
    throw new TerminalFailure(
      "Workflow session identity changed.",
      "correlated_delivery_unresolved",
      true,
    );
  const evidence = await readAttemptTurn(session, turn.requestId);
  if ("correlationFailure" in evidence && evidence.correlationFailure)
    throw new TerminalFailure(
      `${evidence.correlationFailure}: workflow attempt ${turn.requestId} has no verified correlated reply.`,
      evidence.correlationFailure,
      true,
    );
  return "correlated" in evidence && evidence.reply !== undefined
    ? { ...result, reply: evidence.reply }
    : result;
}

const transient = new Set([
  "adapter_launch_failed",
  "adapter_exited",
  "transport_closed",
  "queue_timeout",
]);
export class TerminalFailure extends Error {
  code: unknown;
  promptDelivered: unknown;
  constructor(message: string, code: unknown, promptDelivered: unknown) {
    super(message);
    this.code = code;
    this.promptDelivered = promptDelivered;
  }
  atStep(turn: WorkflowTurn, declaration: Fields) {
    for (const field of ["model", "effort"] as const) {
      if (this.code !== `${field}_unavailable`) continue;
      const setting = fields(declaration[field]).$setting;
      const fix = setting
        ? `Supply --set ${setting}=VALUE`
        : `Choose an advertised ${field}`;
      return new TerminalFailure(
        `${turn.step}.${field} on ${turn.target}: ${this.message} ${fix} compatible with this target.`,
        this.code,
        this.promptDelivered,
      );
    }
    return this;
  }
  get retryable() {
    return (
      this.promptDelivered === false &&
      typeof this.code === "string" &&
      transient.has(this.code)
    );
  }
}
export function terminalReply(
  code: number | null,
  out: string,
  err: string,
  allowMissingReply = false,
) {
  if (!out.trim())
    throw Error(err.trim() || "Child dispatch returned no result.");
  const receipt = JSON.parse(out);
  if (
    code !== null &&
    code > 0 &&
    receipt.status === "failed" &&
    receipt.exitCode === code &&
    !receipt.interrupted
  )
    throw new TerminalFailure(
      receipt.error || "Dispatch failed.",
      receipt.failure?.code,
      receipt.promptDelivered,
    );
  if (code !== 0 || receipt.status !== "completed")
    throw Error(
      receipt.error || `Unexpected dispatch status: ${receipt.status}`,
    );
  if (
    typeof receipt.sessionId !== "string" ||
    !receipt.sessionId ||
    typeof receipt.acpSessionId !== "string" ||
    !receipt.acpSessionId
  )
    throw Error("Dispatch returned no conversation identity.");
  const reply = receipt.finalResponse ?? receipt.text;
  if (!allowMissingReply && typeof reply !== "string")
    throw Error("Dispatch returned no reply.");
  return {
    sessionId: receipt.sessionId as string,
    native: receipt.acpSessionId as string,
    reply,
  };
}

export function receiptEvidence(exitCode: number | null, out: string) {
  try {
    return projectReceipt(exitCode, JSON.parse(out));
  } catch {
    return { status: "unknown", promptDelivered: null, exitCode };
  }
}
function projectReceipt(
  exitCode: number | null,
  r: Partial<{
    status: string;
    target: string;
    messageId: string;
    exitCode: number;
    interrupted: unknown;
    error: string;
    finalResponse: string;
    text: string;
    sessionId: string;
    acpSessionId: string;
    promptDelivered: boolean | null;
    selection: { confirmed: { model?: string } };
    reportedModel: string;
    failure: unknown;
  }> | null,
) {
  const terminal =
    r?.status === "completed"
      ? exitCode === 0
      : exitCode !== null &&
        exitCode === r?.exitCode &&
        ["failed", "interrupted"].includes(r.status ?? "");
  const reply = r?.finalResponse ?? r?.text;
  return {
    status: r?.status ?? "unknown",
    harness: r?.target,
    ...(r?.messageId && { messageId: r.messageId }),
    exitCode,
    sessionId: r?.sessionId,
    acpSessionId: r?.acpSessionId,
    promptDelivered:
      terminal && typeof r?.promptDelivered === "boolean"
        ? r.promptDelivered
        : null,
    confirmedModel: r?.selection?.confirmed?.model ?? null,
    reportedModel: r?.reportedModel ?? null,
    failure: r?.failure,
    error: r?.error,
    interrupted: r?.interrupted,
    reply:
      typeof reply === "string" && Buffer.byteLength(reply) <= 1024 * 1024
        ? reply
        : undefined,
  };
}
