import { type ChildProcess, fork } from "node:child_process";
import { on } from "node:events";
import { stat } from "node:fs/promises";
import type { DirectOptions } from "./direct-session.ts";
import { taubeChildEnv } from "./home.ts";
import { readPrompt } from "./prompt.ts";
import type { QueuePosition } from "./session-queue.ts";
import type { Target } from "./targets.ts";
import type { Worktree } from "./worktree.ts";

type Job = { target: Target; options: DirectOptions };
type Registration =
  | { sessionId: string; queue?: QueuePosition; worktree?: Worktree }
  | { error: string };
type Peer = ChildProcess | NodeJS.Process;

function send(peer: Peer, message: object | string) {
  return new Promise<void>((resolve, reject) => {
    if (!peer.send) throw new Error("Missing dispatch IPC channel.");
    peer.send(message, undefined, {}, (error: Error | null) =>
      error ? reject(error) : resolve(),
    );
  });
}

// Subscribe before sending. A disconnect ends even a pending receive when the
// other process dies between registration and acknowledgement.
function inbox(peer: Peer) {
  if (!peer.connected) throw new Error("Dispatch IPC channel closed.");
  const messages = on(peer, "message", { close: ["disconnect"] });
  return async function receive<T>(): Promise<T> {
    const next = await messages.next();
    if (next.done) throw new Error("Dispatch IPC channel closed.");
    return next.value[0] as T;
  };
}

export async function dispatchDetached(
  entry: string,
  target: Target,
  options: DirectOptions,
) {
  const prompt = await readPrompt(options);
  if (
    !options.resume?.worktree &&
    options.cwd &&
    !(await stat(options.cwd)).isDirectory()
  )
    throw new Error("--cwd must be a directory.");

  // An explicitly detached dispatch has its own lifecycle.
  const env = taubeChildEnv();
  delete env.TAUBE_PROCESS_OWNER;
  const worker = fork(new URL(entry), ["_dispatch-worker"], {
    detached: true,
    env,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    const receive = inbox(worker);
    await send(worker, {
      target,
      options: { ...options, prompt, promptFile: undefined, output: "text" },
    } satisfies Job);
    const registration = await receive<Registration>();
    if ("error" in registration) throw new Error(registration.error);
    if (typeof registration.sessionId !== "string" || !registration.sessionId)
      throw new Error("Missing session ID from dispatch worker.");
    const receipt = {
      sessionId: registration.sessionId,
      queue: registration.queue,
      worktree: registration.worktree,
      resumedFromSessionId: options.resume?.sourceId,
      requestId: options.requestId ?? null,
      target: target.id,
      dispatcher: options.dispatcher ?? null,
      status: "registered",
      resultFile: options.resultFile ?? null,
      resultFileSource: null,
    };
    await new Promise<void>((resolve, reject) => {
      process.stdout.once("error", reject);
      process.stdout.write(`${JSON.stringify(receipt)}\n`, (error) => {
        if (error) return reject(error);
        process.stdout.off("error", reject);
        resolve();
      });
    });
    await send(worker, "start");
    return 0;
  } finally {
    if (worker.connected) worker.disconnect();
    worker.unref();
  }
}

export async function runDetachedWorker() {
  const receive = inbox(process);
  try {
    const { target, options } = await receive<Job>();
    const { runDirectAcp } = await import("./direct-acp.ts");
    return await runDirectAcp(
      target,
      options,
      async (sessionId, worktree, queue) => {
        await send(process, {
          sessionId,
          worktree,
          queue,
        } satisfies Registration);
        if ((await receive<string>()) !== "start")
          throw new Error("Dispatch registration was not acknowledged.");
        if (process.connected) process.disconnect?.();
      },
    );
  } catch (error) {
    if (process.connected)
      await send(process, {
        error: error instanceof Error ? error.message : String(error),
      } satisfies Registration);
    return 1;
  } finally {
    if (process.connected) process.disconnect?.();
  }
}
