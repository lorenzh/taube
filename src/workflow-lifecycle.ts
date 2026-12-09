import { type ChildProcess, execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { signalMarkedProcesses } from "./acp-process.ts";

const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export class WorkflowLimit extends Error {
  limit: string;
  path: string;
  constructor(limit: string, path: string) {
    super(`Workflow reached ${limit} at ${path}.`);
    this.limit = limit;
    this.path = path;
  }
  toJSON() {
    return { code: "limit_reached", limit: this.limit, path: this.path };
  }
}

// The journal writer can check its projected total before appending an event.
export const journalByteLimit = 256 * 1024 * 1024;
export function checkJournalBytes(
  bytes: number,
  path: string,
  maximum = journalByteLimit,
) {
  if (bytes > maximum) throw new WorkflowLimit("journalBytes", path);
}

export class DispatchChild {
  private timer?: ReturnType<typeof setTimeout>;
  private child: ChildProcess;
  private marker: string;
  constructor(child: ChildProcess, marker: string) {
    this.child = child;
    this.marker = marker;
  }
  interrupt() {
    if (this.timer) return;
    // Node emulates SIGINT on Windows by terminating only the root process.
    if (process.platform === "win32") this.force();
    else this.child.kill("SIGINT");
    this.timer = setTimeout(() => this.force(), 10_000);
  }
  force() {
    const pid = this.child.pid;
    if (pid && this.child.exitCode === null && this.child.signalCode === null) {
      if (process.platform === "win32") {
        execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], () => {});
      } else {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
    signalMarkedProcesses(this.marker, "SIGKILL");
  }
  async finish(cleanup: boolean) {
    clearTimeout(this.timer);
    if (cleanup) await reapMarked(this.marker);
  }
}

async function reapMarked(marker: string) {
  // A killed dispatch may leave its separately grouped adapter behind.
  while (signalMarkedProcesses(marker, "SIGKILL")) await delay(10);
}

export class RunLifecycle {
  controller = new AbortController();
  children = new Set<DispatchChild>();
  interrupted = false;
  path = "";
  private timer: ReturnType<typeof setTimeout>;
  private deadline: number;
  constructor(seconds: number) {
    this.deadline = performance.now() + seconds * 1000;
    this.timer = setTimeout(
      () => this.stop(new WorkflowLimit("runTimeout", this.path)),
      seconds * 1000,
    );
    for (const signal of signals) process.on(signal, this.interrupt);
  }
  check(path: string) {
    this.path = path;
    if (performance.now() >= this.deadline)
      this.stop(new WorkflowLimit("runTimeout", path));
    this.controller.signal.throwIfAborted();
  }
  limit(name: string, path: string): never {
    this.stop(new WorkflowLimit(name, path));
    throw this.controller.signal.reason;
  }
  requestStop() {
    this.interrupt();
  }
  private interrupt = () => {
    if (this.interrupted) {
      for (const child of this.children) child.force();
    } else {
      this.interrupted = true;
      this.stop(Error("Workflow interrupted."));
    }
  };
  stop(reason: Error) {
    this.controller.abort(reason);
    for (const child of this.children) child.interrupt();
  }
  async finish(runId: string) {
    clearTimeout(this.timer);
    try {
      await reapMarked(`TAUBE_WORKFLOW_PROCESS_OWNER=${runId}`);
    } finally {
      for (const signal of signals) process.off(signal, this.interrupt);
    }
  }
}
