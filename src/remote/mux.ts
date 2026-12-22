// Runs the Linux mux driver with a separate control result pipe.
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { addAbortSignal, type Readable } from "node:stream";
import { text } from "node:stream/consumers";
import {
  type AdmissionRequest,
  muxDriverParts,
  muxExecutable,
  muxPython,
  muxQualification,
} from "./admission.ts";
import { markerPath, type Socket } from "./control.ts";
import { channelRefusalFix, SshProbeError } from "./ssh-errors.ts";
import { ttyName } from "./tty.ts";

// Node can run the source entry point directly. Bun embeds the bundled asset.
const driver = import.meta.url.endsWith(".ts")
  ? muxDriverParts
      .map((part) =>
        readFileSync(new URL(`./${part}`, import.meta.url), "utf8"),
      )
      .join("\n")
  : (await import("./mux-driver-asset.ts")).default;

type Streams = "ignore" | "pipe";
const teardownMs = 2000;
type DriverContext = {
  socket: Socket;
  destination: string;
  configIdentity: string;
  deadline: number;
};

export function managedConfigCommand(argv: string[]): [string, string[]] {
  const executable = muxExecutable();
  if (!executable) throw new Error("admission_unsupported");
  return [
    muxPython,
    ["-I", "-B", "-c", driver, "config", JSON.stringify({ executable, argv })],
  ];
}

function spawnDriver(
  action: string,
  request: object,
  stdin: Streams,
  detached = false,
) {
  return spawn(
    muxPython,
    ["-I", "-B", "-c", driver, action, JSON.stringify(request)],
    {
      stdio: [stdin, "pipe", "pipe", "pipe"],
      detached,
    },
  );
}

function args({ socket, ...request }: DriverContext) {
  const executable = muxExecutable();
  if (!executable)
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  return {
    ...request,
    path: socket.path,
    marker: markerPath(socket),
    executable,
  };
}

function readIdle(persist: string) {
  if (persist === "yes") return null;
  const seconds: Record<string, number> = {
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 604800,
  };
  const total = [...persist.matchAll(/(\d+)([smhdw]?)/gi)].reduce(
    (sum, match) =>
      sum + Number(match[1]) * seconds[match[2].toLowerCase() || "s"],
    0,
  );
  if (!Number.isSafeInteger(total) || total < 1)
    throw new Error("Invalid SSH idle duration");
  return total;
}

function controlResult(child: ChildProcess) {
  const result = text(child.stdio[3] as Readable);
  const closed = new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("exit", resolve),
  );
  return Promise.all([closed, result]);
}

export type MuxRun = ReturnType<typeof openMux>;
export function openMux(
  request: AdmissionRequest,
  socket: Socket,
  command: string,
  prompt?: Readable,
) {
  if (!muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  const { signal, ...context } = request;
  if (signal?.aborted)
    throw new SshProbeError("connection_lost", "connection_lost");
  const child = spawnDriver(
    "relay",
    { ...args({ ...context, socket }), command, teardownMs },
    "pipe",
  );
  let interruption = 0;
  const done = controlResult(child).then(([code, result]) => {
    const lines = result.trim().split("\n");
    if (lines.includes("connection_lost") || !lines[0])
      throw new SshProbeError("connection_lost", "connection_lost");
    if (lines.includes("ssh_channel_refused"))
      throw new SshProbeError(
        `ssh_channel_refused: ${channelRefusalFix.message}`,
        "ssh_channel_refused",
      );
    if (lines.includes("mux_request_refused"))
      throw new Error("mux_request_refused");
    if (lines.includes("ssh_operation_uncertain") || code === null)
      throw new Error("ssh_operation_uncertain");
    return code === 0 && interruption ? interruption : code;
  });
  const input = new AbortController();
  const writer = child.stdin;
  writer?.on("error", () => {});
  let cutoff: ReturnType<typeof setTimeout> | undefined;
  const interrupt = (exitCode: number) => {
    if (input.signal.aborted) return;
    interruption = exitCode;
    input.abort();
    writer?.destroy();
    if (child.stdout && child.stdout.readableFlowing !== null) {
      child.stdout.unpipe(process.stdout);
      child.stdout.resume();
    }
    // Give SSH time to deliver input EOF on this channel and collect the exit.
    cutoff = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, teardownMs);
  };
  const cancel = () => interrupt(143);
  void (
    prompt ? text(addAbortSignal(input.signal, prompt)) : Promise.resolve("")
  ).then((value) => {
    if (!input.signal.aborted) writer?.write(`${JSON.stringify(value)}\n`);
  }, cancel);
  const timer = setTimeout(
    () => interrupt(124),
    Math.max(0, request.deadline - Date.now()),
  );
  signal?.addEventListener("abort", cancel, { once: true });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, cancel);
  const result = done.finally(() => {
    signal?.removeEventListener("abort", cancel);
    clearTimeout(timer);
    clearTimeout(cutoff);
    input.abort();
    writer?.destroy();
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.off(signal, cancel);
  });
  return { child, done: result, cancel, interrupted: () => interruption !== 0 };
}

export async function launchMux(
  context: DriverContext,
  persist: string,
  argv: string[],
) {
  const child = spawnDriver(
    "launch",
    {
      ...args(context),
      idle: readIdle(persist),
      tty: await ttyName(),
      argv,
    },
    "ignore",
    true,
  );
  const cancel = () => child.kill("SIGTERM");
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, cancel);
  const timer = setTimeout(cancel, Math.max(0, context.deadline - Date.now()));
  try {
    const [ready, diagnostic] = await Promise.all([
      text(child.stdout as Readable),
      text(child.stderr as Readable),
      new Promise<void>((resolve, reject) =>
        child.once("error", reject).once("spawn", resolve),
      ),
    ]);
    // The driver reports the approved SSH child, so authentication evidence
    // can be tied to the process that actually logged in.
    const pid = Number(/^ready ([1-9][0-9]*)\s*$/.exec(ready)?.[1]);
    if (!Number.isSafeInteger(pid) || pid === child.pid)
      throw new Error(diagnostic.trim() || "Detached SSH startup failed");
    child.unref();
    return pid;
  } finally {
    clearTimeout(timer);
    (child.stdio[3] as Readable).destroy();
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.off(signal, cancel);
  }
}

export async function stopMux(context: DriverContext, force: boolean) {
  const child = spawnDriver("stop", { ...args(context), force }, "ignore");
  child.stdout?.resume();
  const [[code, result], diagnostic] = await Promise.all([
    controlResult(child),
    text(child.stderr as Readable),
  ]);
  if (code === 0 && result.trim() === "disconnected") return true;
  if (code === 0 && result.trim() === "not_connected") return false;
  throw new Error(diagnostic.trim() || "SSH shutdown outcome unknown");
}
