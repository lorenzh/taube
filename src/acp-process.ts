import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { Adapter } from "./adapter.ts";
import { taubeChildEnv } from "./home.ts";

export const shutdownGrace = 300;

export function spawnAdapter(
  adapter: Adapter,
  cwd: string,
  env = adapter.env,
  bufferStderr = false,
) {
  const options = { cwd, env, detached: process.platform !== "win32" };
  const child =
    !bufferStderr && process.env.TAUBE_DEBUG === "1"
      ? spawn(adapter.command, adapter.args, {
          ...options,
          stdio: ["pipe", "pipe", "inherit"],
        })
      : spawn(adapter.command, adapter.args, { ...options, stdio: "pipe" });
  const stderr = child.stderr;
  const limit = 8 * 1024;
  let tail = Buffer.alloc(0);
  stderr?.on("data", (chunk: Buffer) => {
    const suffix = chunk.subarray(-limit);
    const keep = Math.min(tail.length, limit - suffix.length);
    tail = Buffer.concat([tail.subarray(tail.length - keep), suffix]);
  });
  // A diagnostic pipe error must not replace the ACP result.
  const drained = stderr && finished(stderr).catch(() => {});
  async function finishStderr(report: boolean) {
    if (!stderr) return; // Debug output already streams to the caller.
    if (report) {
      // A descendant can keep the pipe open after the launcher exits.
      await Promise.race([
        drained,
        delay(shutdownGrace, undefined, { ref: false }),
      ]);
      if (tail.length) {
        process.stderr.write(tail);
        if (tail.at(-1) !== 10) process.stderr.write("\n");
      }
    }
    stderr.destroy();
  }
  return { child, finishStderr };
}

// A background shell can create a new session and be reparented before the
// adapter exits. Its inherited run marker still identifies it in procfs.
export function signalMarkedProcesses(marker: string, signal: NodeJS.Signals) {
  let signalled = false;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const env = readFileSync(`/proc/${entry}/environ`, "latin1");
      if (!env.split("\0").includes(marker)) continue;
      process.kill(Number(entry), signal);
      signalled = true;
    } catch {
      // Processes can exit or be inaccessible to the dispatch user.
    }
  }
  return signalled;
}

export async function stopAdapter(
  child: ChildProcess,
  exited: Promise<unknown>,
  runId?: string,
) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      // Windows has no POSIX process groups. Terminate the tree while its root exists.
      await new Promise<void>((done) =>
        execFile(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          {
            timeout: 2000,
            windowsHide: true,
            env: taubeChildEnv(),
          },
          () => done(),
        ),
      );
      child.kill();
    }
    return;
  }
  // npm launchers may exit while their adapter or agent still owns a pipe.
  const group = -child.pid;
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(group, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  };
  if (signalGroup("SIGTERM")) {
    await Promise.race([
      exited,
      delay(shutdownGrace, undefined, { ref: false }),
    ]);
    signalGroup("SIGKILL");
  }
  if (
    process.platform === "linux" &&
    runId &&
    signalMarkedProcesses(`TAUBE_PROCESS_OWNER=${runId}`, "SIGTERM")
  ) {
    await delay(shutdownGrace);
    signalMarkedProcesses(`TAUBE_PROCESS_OWNER=${runId}`, "SIGKILL");
  }
}

export function adapterOutput(
  stdout: Readable,
  beforeRead?: () => Promise<void>,
) {
  const bytes = stdout[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (beforeRead) await beforeRead();
      const next = await bytes.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() {
      stdout.destroy();
    },
  });
}
