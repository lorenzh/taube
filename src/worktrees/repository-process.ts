// Runs Git in a killable group with independent silence and elapsed-time limits.
import { type ChildProcess, spawn } from "node:child_process";
import { readConfig } from "../dispatch-defaults.ts";
import { repositoryError } from "./repository-url.ts";

export type GitRun = {
  cwd: string;
  args: string[];
  transfer?: "fetch" | "push" | "bundle";
  signal?: AbortSignal;
};

function environment() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("GIT_") ||
        [
          "GIT_CONFIG_GLOBAL",
          "GIT_CONFIG_SYSTEM",
          "GIT_CONFIG_NOSYSTEM",
          "GIT_SSH_COMMAND",
        ].includes(key),
    ),
  );
  return {
    ...env,
    GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
    GIT_TERMINAL_PROMPT: "0",
    // The receiver's own environment is set before any agent runs, so an SSH
    // command configured there is the operator's. Git configuration is not: the
    // agent can write it, which is why core.sshCommand stays refused.
    GIT_SSH_COMMAND:
      env.GIT_SSH_COMMAND ||
      "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  };
}

function killGroup(child: ChildProcess) {
  try {
    if (child.pid && process.platform !== "win32")
      process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function diagnostic(chunk: Buffer) {
  const text = chunk.subarray(-4096).toString();
  if (text.includes("not allowed") && /transport|protocol/i.test(text))
    return "transport";
  if (
    /fsck|bad object|failed to read object|did not receive expected object|invalid index-pack|corrupt|inflate/i.test(
      text,
    )
  )
    return "integrity";
}
function failure(
  run: GitRun,
  code: number | null,
  reason: ReturnType<typeof diagnostic>,
) {
  if (reason === "transport")
    return repositoryError(
      "repo_transport_denied",
      "Repository transport is denied.",
    );
  let message =
    run.transfer === "push"
      ? "Git push was rejected or failed."
      : "Managed Git operation failed.";
  if (reason === "integrity")
    message =
      "Git object integrity verification failed. Repair the source repository or inspect the existing cache before retrying.";
  // Downstream Git and credential helpers can print arbitrary sensitive text.
  return Object.assign(repositoryError("repo_prepare_failed", message), {
    code,
  });
}

function collect(
  run: GitRun,
  totalMs: number,
  idleMs?: number,
): Promise<string> {
  const { args, cwd, signal } = run;
  signal?.throwIfAborted();
  const child = spawn("git", args, {
    cwd,
    env: environment(),
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let last = started;
    let timer: ReturnType<typeof setTimeout>;
    let stopped: unknown;
    let length = 0;
    let finding: ReturnType<typeof diagnostic>;
    const output: Buffer[] = [];
    function stop(reason: unknown) {
      stopped ??= reason;
      clearTimeout(timer);
      killGroup(child);
    }
    function check() {
      const now = performance.now();
      const left =
        Math.min(started + totalMs, last + (idleMs ?? Infinity)) - now;
      if (left <= 0) {
        stop(
          repositoryError(
            run.transfer ? "repo_transfer_timeout" : "repo_prepare_failed",
            run.transfer
              ? "Managed Git transfer exceeded its time limit."
              : "Managed Git operation timed out.",
          ),
        );
      } else
        timer = setTimeout(check, Math.min(Math.ceil(left), 2_147_483_647));
    }
    const abort = () => stop(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      last = performance.now();
      if (run.transfer === "fetch" || run.transfer === "push") return;
      length += chunk.length;
      if (length <= 64 * 1024 * 1024) output.push(chunk);
      else
        stop(
          repositoryError(
            "repo_prepare_failed",
            "Managed Git output exceeded its limit.",
          ),
        );
    });
    child.stderr.on("data", (chunk: Buffer) => {
      last = performance.now();
      finding ??= diagnostic(chunk);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      stopped ??=
        error.code === "ENOENT"
          ? repositoryError(
              "git_missing",
              "Git is required on the repository host.",
            )
          : repositoryError(
              "repo_prepare_failed",
              "Could not start managed Git.",
            );
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (stopped) reject(stopped);
      else if (code !== 0) reject(failure(run, code, finding));
      else resolve(Buffer.concat(output).toString());
    });
    check();
  });
}

export async function repositoryProcess(run: GitRun) {
  if (!run.transfer) return collect(run, 10_000);
  const { repositoryTransfer } = await readConfig();
  return collect(
    run,
    repositoryTransfer?.totalTimeoutMs ?? 1_800_000,
    repositoryTransfer?.idleTimeoutMs ?? 60_000,
  );
}
