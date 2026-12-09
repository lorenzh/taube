import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { taubeChildEnv } from "./home.ts";

import { DispatchChild, type RunLifecycle } from "./workflow-lifecycle.ts";

export type WorkflowTurn = {
  runId: string;
  requestId: string;
  depth: number;
  cwd: string;
  sessionId?: string;
  target: string;
  model?: string;
  effort?: string;
  edits: boolean;
  prompt: string;
};
function childArgs(turn: WorkflowTurn) {
  const selector = turn.sessionId
    ? ["--session", turn.sessionId]
    : [turn.target, "--cwd", turn.cwd];
  if (!turn.sessionId && turn.model) selector.push("--model", turn.model);
  if (!turn.sessionId && turn.effort) selector.push("--effort", turn.effort);
  return [
    "dispatch",
    ...selector,
    "--dispatcher",
    turn.runId,
    "--request-id",
    turn.requestId,
    "--output",
    "json",
    "--installed-only",
    "--permission-mode",
    "deny",
    "--no-allow",
    turn.edits ? "--accept-edits" : "--no-accept-edits",
  ];
}
export async function dispatchTurn(
  turn: WorkflowTurn,
  lifecycle: RunLifecycle,
  signal: AbortSignal,
) {
  const child = spawn(process.execPath, [process.argv[1], ...childArgs(turn)], {
    cwd: turn.cwd,
    detached: process.platform !== "win32",
    stdio: "pipe",
    env: {
      ...taubeChildEnv(),
      TAUBE_WORKFLOW_ATTEMPT_OWNER: `${turn.runId}/${turn.requestId}`,
      TAUBE_WORKFLOW_DEPTH: String(turn.depth),
      TAUBE_WORKFLOW_PROCESS_OWNER: turn.runId,
    },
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
    signal.throwIfAborted();
    const result = terminalReply(code, out, err);
    completed = true;
    return result;
  } finally {
    await closed.catch(() => {});
    signal.removeEventListener("abort", interrupt);
    await owned.finish(!completed);
    lifecycle.children.delete(owned);
  }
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
  get retryable() {
    return (
      this.promptDelivered === false &&
      typeof this.code === "string" &&
      transient.has(this.code)
    );
  }
}
export function terminalReply(code: number | null, out: string, err: string) {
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
  if (typeof reply !== "string") throw Error("Dispatch returned no reply.");
  return {
    sessionId: receipt.sessionId as string,
    native: receipt.acpSessionId as string,
    reply,
  };
}
