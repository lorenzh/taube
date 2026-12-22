import { type ChildProcess, fork } from "node:child_process";
import { on } from "node:events";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { DispatchFailure } from "./contract.ts";
import type { DirectOptions } from "./direct-session.ts";
import {
  ignoredLauncherNotice,
  type RegistrationReceipt,
  registrationReceipt,
  replayableRequest,
} from "./dispatch/request-receipt.ts";
import {
  type Defaults,
  effectiveDefaults,
  resolvedOptions,
  type Settings,
} from "./dispatch-defaults.ts";
import { DispatchError } from "./dispatch-error.ts";
import { membership, planGroup, registerGroup } from "./groups.ts";
import { taubeChildEnv } from "./home.ts";
import { readPrompt } from "./prompt.ts";
import { reserveQueueSequences } from "./session-queue.ts";
import { findTarget, type Target } from "./targets.ts";
import { validWorktreeName, worktreeSnapshot } from "./worktree.ts";

type Job = { target: Target; options: DirectOptions };
type Registration =
  | RegistrationReceipt
  | { error: string; failure?: DispatchFailure };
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

async function registerDetached(
  entry: string,
  target: Target,
  options: DirectOptions,
) {
  const prompt = await readPrompt(options);
  if (
    !replayableRequest(options) &&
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
    if ("error" in registration) {
      if (registration.failure)
        throw new DispatchError(registration.error, registration.failure);
      throw new Error(registration.error);
    }
    if (typeof registration.sessionId !== "string" || !registration.sessionId)
      throw new Error("Missing session ID from dispatch worker.");
    if (registration.worktree?.notes?.includes("project_launcher_ignored"))
      process.stderr.write(`${ignoredLauncherNotice}\n`);
    return {
      receipt: replayableRequest(options)
        ? registration
        : registrationReceipt(target, options, {
            sessionId: registration.sessionId,
            setup: registration.setup,
            worktree: registration.worktree,
            queue: registration.queue,
          }),
      start: () => send(worker, "start"),
      close: () => closeWorker(worker),
    };
  } catch (error) {
    closeWorker(worker);
    throw error;
  }
}
function closeWorker(worker: ChildProcess) {
  if (worker.connected) worker.disconnect();
  worker.unref();
}
async function printReceipt(receipt: unknown) {
  await new Promise<void>((resolve, reject) => {
    process.stdout.once("error", reject);
    process.stdout.write(`${JSON.stringify(receipt)}\n`, (error) => {
      if (error) return reject(error);
      process.stdout.off("error", reject);
      resolve();
    });
  });
}
export async function dispatchDetached(
  entry: string,
  target: Target,
  options: DirectOptions,
) {
  const worker = await registerDetached(entry, target, options);
  try {
    await printReceipt(worker.receipt);
    await worker.start();
    return 0;
  } finally {
    worker.close();
  }
}
function writable({
  permissionMode,
  mode,
  allowances,
}: ReturnType<typeof resolvedOptions>) {
  return (
    permissionMode === "caller" ||
    !!mode ||
    allowances.some((a) => !["read", "search", "think", "fetch"].includes(a))
  );
}
export async function dispatchGroup(
  entry: string,
  specs: string[],
  name: string | undefined,
  options: DirectOptions,
  resultDir?: string,
  defaults?: Defaults,
  cli: Settings = {},
  sharedCwd = false,
) {
  const claim = planGroup(specs, options.dispatcher ?? null, name);
  const prompt = await readPrompt(options);
  const cwd = options.cwd ?? process.cwd();
  for (const member of claim.members)
    if (!(await validWorktreeName(cwd, member.requestId)))
      throw new Error(
        `Invalid worktree name ${member.requestId}; choose another label=NAME.`,
      );
  const members = await Promise.all(
    claim.members.map(async (m) => {
      const target = options.installedOnly
        ? await (await import("./installed-target.ts")).installedTarget(
            m.target,
            cwd,
          )
        : await findTarget(m.target, { required: true });
      if (!target) throw new Error(`Unknown target: ${m.target}`);
      const resolved = resolvedOptions(
        effectiveDefaults(defaults, target, {
          ...cli,
          model: m.model ?? undefined,
          effort: m.effort ?? undefined,
        }),
      );
      if (options.remote && resolved.permissionMode === "caller")
        throw new Error("Remote dispatch requires --permission-mode deny.");
      return { target, resolved };
    }),
  );
  if (
    options.worktree === undefined &&
    !options.repository &&
    !sharedCwd &&
    (options.acceptEdits || members.some(({ resolved }) => writable(resolved)))
  )
    throw new Error(
      "Write-capable group members require --worktree or --shared-cwd.",
    );
  const snapshot =
    options.worktree === undefined
      ? undefined
      : await worktreeSnapshot(cwd, options.worktreeBase, options.sshForwarded);
  const workers: Awaited<ReturnType<typeof registerDetached>>[] = [];
  try {
    await registerGroup(claim, async (errors) => {
      const first = await reserveQueueSequences(specs.length);
      await Promise.all(
        claim.members.map(async (m) => {
          try {
            const { target, resolved } = members[m.index - 1];
            workers[m.index - 1] = await registerDetached(entry, target, {
              ...options,
              prompt,
              promptFile: undefined,
              ...resolved,
              requestId: m.requestId,
              memberId: m.sessionId,
              group: membership(claim, m),
              reservedQueueSeq: first + m.index - 1,
              worktreeSnapshot: snapshot,
              resultFile: resultDir && resolve(resultDir, `${m.requestId}.md`),
            });
          } catch (error) {
            errors.set(
              m.index,
              error instanceof Error ? error.message : String(error),
            );
          }
        }),
      );
      if (errors.size) throw new Error([...errors.values()].join("\n"));
    });
    const participants = workers.map(({ receipt }, i) => ({
      ...receipt,
      label: claim.members[i].label,
      index: i + 1,
    }));
    await printReceipt({
      group: claim.group,
      status: "registered",
      participants,
    });
    await Promise.all(workers.map((w) => w.start()));
    return 0;
  } finally {
    for (const worker of workers) worker?.close();
  }
}

async function sendReplayReceipt(
  receipt: RegistrationReceipt,
  receive: ReturnType<typeof inbox>,
) {
  // A connected parent acknowledges only after printing the receipt.
  // On disconnect the registered worker still owns the start decision.
  if (!process.connected) return;
  await send(process, receipt).catch(() => {});
  if (!process.connected) return;
  const acknowledgement = await receive<string>().catch(() => undefined);
  if (acknowledgement !== undefined && acknowledgement !== "start")
    throw new Error("Dispatch registration was not acknowledged.");
  if (process.connected) process.disconnect?.();
}

export async function runDetachedWorker() {
  const receive = inbox(process);
  try {
    const { target, options } = await receive<Job>();
    const { runDirectAcp } = await import("./direct-acp.ts");
    return await runDirectAcp(target, options, async (receipt) => {
      if (replayableRequest(options))
        return sendReplayReceipt(receipt, receive);
      await send(process, receipt);
      if ((await receive<string>()) !== "start")
        throw new Error("Dispatch registration was not acknowledged.");
      if (process.connected) process.disconnect?.();
    });
  } catch (error) {
    if (process.connected)
      await send(process, {
        error: error instanceof Error ? error.message : String(error),
        failure: error instanceof DispatchError ? error.failure : undefined,
      } satisfies Registration);
    return 1;
  } finally {
    if (process.connected) process.disconnect?.();
  }
}
