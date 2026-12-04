import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { Adapter } from "./adapter.ts";
import { taubeChildEnv } from "./home.ts";

export const shutdownGrace = 300;

export function spawnAdapter(adapter: Adapter, cwd: string, env = adapter.env) {
  return spawn(adapter.command, adapter.args, {
    cwd,
    env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "inherit"],
  });
}

// A background shell can create a new session and be reparented before the
// adapter exits. Its inherited run marker still identifies it in procfs.
function signalRunProcesses(runId: string, signal: NodeJS.Signals) {
  const marker = `TAUBE_PROCESS_OWNER=${runId}`;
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
    signalRunProcesses(runId, "SIGTERM")
  ) {
    await delay(shutdownGrace);
    signalRunProcesses(runId, "SIGKILL");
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
