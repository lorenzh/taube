import { spawn } from "node:child_process";
import { lstat, open, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { HostConfig } from "./dispatch-defaults.ts";
import {
  controlCommand,
  controlSocket,
  inspectConnection,
  liveIdentity,
  markerPath,
  prepareControl,
  publishApproval,
} from "./remote/control.ts";
import { withFileLock } from "./session-lease.ts";

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
async function sshArgs(config: HostConfig, command: string, strict = false) {
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  if (strict) options.push("StrictHostKeyChecking=yes");
  const explicit = controlSocket(config);
  const transient = controlSocket(config, true);
  const existing =
    explicit && (await lstat(explicit.path).catch(() => undefined));
  // Batch fallback must never create a master at the explicit socket path.
  if (existing?.isSocket() && explicit)
    options.push("ControlMaster=no", "ControlPersist=no", explicit.option);
  else if (transient && (await prepareControl(transient)))
    options.push("ControlMaster=auto", transient.option, "ControlPersist=60");
  else options.push("ControlMaster=no", "ControlPath=none");
  return [...options.flatMap((o) => ["-o", o]), "--", config.ssh, command];
}
function remoteCommand(
  config: HostConfig,
  argv: string[],
  env: Record<string, string> = {},
) {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${quote(v)}`);
  return [
    ...vars,
    ...[...(config.command ?? ["taube"]), ...argv].map(quote),
  ].join(" ");
}
function sshError(code: number | null, stderr: string) {
  if (code === 255 && /Permission denied \(/.test(stderr))
    return "auth_required";
  if (code === 255 && /Host key verification failed/.test(stderr))
    return "host_key_unknown";
  return `unreachable: ${stderr.trim() || `ssh exited ${code}`}`;
}
type ProbeErrorCode =
  | "auth_required"
  | "host_key_unknown"
  | "host_key_changed"
  | "host_key_verification_failed"
  | "timeout"
  | "unreachable"
  | "taube_missing"
  | "remote_command_failed"
  | "taube_failed";

export class SshProbeError extends Error {
  readonly errorCode: ProbeErrorCode;
  constructor(message: string, errorCode: ProbeErrorCode) {
    super(message);
    this.errorCode = errorCode;
  }
}

async function probeCommand(
  config: HostConfig,
  command: string,
  deadline: number,
  strict = false,
) {
  const child = spawn("ssh", await sshArgs(config, command, strict), {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      } else child.kill("SIGKILL");
    },
    Math.max(1, deadline - Date.now()),
  );
  try {
    const [stdout, stderr, code] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      new Promise<number | null>((resolve, reject) =>
        child.once("error", reject).once("close", resolve),
      ),
    ]);
    return { code, stderr, stdout, timedOut };
  } finally {
    clearTimeout(timer);
  }
}
type Probe = Awaited<ReturnType<typeof probeCommand>>;

function hostKeyError(stderr: string) {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr))
    return "host_key_changed";
  if (
    /No .* host key is known for .* and you have requested strict checking/.test(
      stderr,
    )
  )
    return "host_key_unknown";
  if (/Host key verification failed/.test(stderr))
    return "host_key_verification_failed";
}

async function connectionErrorCode(
  config: HostConfig,
  stderr: string,
  deadline: number,
): Promise<ProbeErrorCode> {
  const keyError = hostKeyError(stderr);
  // Batch mode can omit the reason for a failed host-key check. Strict
  // checking supplies it without accepting a key during diagnosis.
  if (keyError === "host_key_verification_failed" && Date.now() < deadline) {
    const strict = await probeCommand(config, ":", deadline, true);
    if (strict.code === 255) return hostKeyError(strict.stderr) ?? keyError;
  }
  if (keyError) return keyError;
  if (/Permission denied \(|Too many authentication failures/i.test(stderr))
    return "auth_required";
  if (/(?:connection|operation) timed out/i.test(stderr)) return "timeout";
  return "unreachable";
}

async function probeErrorCode(
  config: HostConfig,
  r: Probe,
  deadline: number,
): Promise<ProbeErrorCode> {
  if (r.timedOut) return "timeout";
  if (r.code === 255) return connectionErrorCode(config, r.stderr, deadline);
  if (config.command) return "remote_command_failed";
  const notFound =
    /taube: (?:command )?not found|(?:command not found|unknown command): taube/i;
  if (r.code === 127 && notFound.test(r.stderr) && Date.now() < deadline) {
    // Exit 127 can also come from inside a launcher. Check the same PATH.
    const missing = "taube launcher absent";
    const lookup = await probeCommand(
      config,
      `command -v 'taube' >/dev/null 2>&1 || printf '%s\\n' '${missing}'`,
      deadline,
    );
    if (lookup.code === 0 && lookup.stdout.trim() === missing)
      return "taube_missing";
  }
  return "taube_failed";
}

export async function sshProbe(config: HostConfig, tracking?: string[]) {
  const deadline = Date.now() + 3000;
  const command = remoteCommand(
    config,
    ["host-info", "--json"],
    tracking ? { TAUBE_TRACK_SESSIONS: JSON.stringify(tracking) } : {},
  );
  const r = await probeCommand(config, command, deadline);
  if (r.code === 0) return r.stdout;
  // Releases before host protocol 1 reject host-info at command lookup.
  if (r.code === 1 && /taube: Expected .*See taube --help/.test(r.stderr)) {
    const version = await probeCommand(
      config,
      remoteCommand(config, ["--version"]),
      deadline,
    );
    if (version.code === 0)
      return JSON.stringify({
        protocolVersion: 0,
        taubeVersion: version.stdout.trim(),
      });
  }
  throw new SshProbeError(
    sshError(r.code, r.stderr || "probe timeout"),
    await probeErrorCode(config, r, deadline),
  );
}
function tag(value: unknown, host: string, turn: boolean): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => tag(v, host, false));
  const obj = value as Record<string, unknown>;
  if (turn || "sessionId" in obj || ("id" in obj && "status" in obj))
    obj.host = host;
  if (obj.queue && typeof obj.queue === "object" && "pool" in obj.queue)
    obj.queue.pool = host;
  for (const key of [
    "session",
    "sessions",
    "participants",
    "pending",
    "completed",
    "results",
  ])
    if (obj[key]) obj[key] = tag(obj[key], host, false);
  return obj;
}
type Receive = (value: unknown) => Promise<unknown>;
async function relayOutput(
  stdout: Readable,
  format: "raw" | "json" | "lines",
  host: string,
  argv: string[],
  receive?: Receive,
) {
  if (format === "raw") {
    stdout.pipe(process.stdout, { end: false });
    return;
  }
  const emit = async (s: string) => {
    if (!s.trim()) return;
    const tagged = tag(
      JSON.parse(s),
      host,
      argv[0] === "sessions" && argv[1] === "turns",
    );
    const value = receive ? await receive(tagged) : tagged;
    if (value !== undefined) console.log(JSON.stringify(value));
  };
  if (format === "json") await emit(await text(stdout));
  else
    for await (const line of createInterface({ input: stdout }))
      await emit(line);
}

export async function relay(
  config: HostConfig,
  host: string,
  argv: string[],
  env: Record<string, string>,
  format: "raw" | "json" | "lines",
  file?: string,
  receive?: Receive,
) {
  const args = await sshArgs(config, remoteCommand(config, argv, env));
  const input = file === undefined ? undefined : await open(file);
  const child = spawn("ssh", args, {
    stdio: [input?.fd ?? "inherit", "pipe", "pipe"],
  });
  const done = new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  const stdout = child.stdout;
  if (!stdout || !child.stderr) throw new Error("Missing SSH output pipes");
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-8192);
    process.stderr.write(chunk);
  });
  const stop = () => child.kill();
  process.stdout.once("close", stop);

  try {
    const [code] = await Promise.all([
      done,
      relayOutput(stdout, format, host, argv, receive),
    ]);
    if (code === 255) throw new Error(sshError(code, diagnostic));
    return code ?? 1;
  } finally {
    process.stdout.off("close", stop);
    if (child.exitCode === null) child.kill();
    await input?.close();
  }
}

async function runSsh(args: string[], interactive: boolean) {
  const child = spawn("ssh", args, {
    stdio: interactive ? "inherit" : ["ignore", "ignore", "pipe"],
  });
  const stderr = child.stderr ? text(child.stderr) : Promise.resolve("");
  const code = await new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  return { code, stderr: await stderr };
}
const unsupported =
  "multiplexing_unsupported: set LOSOFT_TAUBE_HOME to a short path on a filesystem that supports Unix sockets.";
/**
 * Opens a persistent SSH master connection on the control socket that every
 * later batch-mode call reuses. OpenSSH runs without BatchMode here, so it
 * can ask for a key passphrase, a password, a second factor or a host key.
 * `persist` is an OpenSSH time or "yes" for no idle limit.
 */
export async function sshConnect(config: HostConfig, persist: string) {
  const socket = controlSocket(config);
  if (!socket || !(await prepareControl(socket))) throw new Error(unsupported);
  const status = await withFileLock(`${markerPath(socket)}.lock`, async () => {
    if ((await inspectConnection(config)).connection === "open")
      return "already_connected" as const;
    await rm(markerPath(socket), { force: true });
    if (await liveIdentity(socket, config)) {
      const stopped = await controlCommand(socket, config.ssh, "stop");
      if (stopped.code !== 0)
        throw new Error("Could not stop the previous SSH master");
    }
    // A dead master can leave its pathname behind after an abrupt exit.
    await rm(socket.path, { force: true });
    await startMaster(config, persist, socket);
    return "connected" as const;
  });
  if (!status) throw new Error("Could not lock SSH connection state");
  return status;
}
async function startMaster(
  config: HostConfig,
  persist: string,
  socket: NonNullable<ReturnType<typeof controlSocket>>,
) {
  const r = await runSsh(
    [
      "-o",
      "BatchMode=no",
      "-o",
      "ControlMaster=yes",
      "-o",
      socket.option,
      "-o",
      `ControlPersist=${persist}`,
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "ServerAliveCountMax=3",
      "-N",
      "-f",
      "--",
      config.ssh,
    ],
    true,
  );
  if (r.code !== 0) throw new Error(`ssh exited ${r.code}`);
  await publishApproval(socket, config);
}
/**
 * Closes the master connection. Without `force`, running sessions finish
 * and the master exits after them; with `force`, they end at once.
 */
export async function sshDisconnect(config: HostConfig, force = false) {
  const socket = controlSocket(config);
  if (!socket || !(await lstat(socket.directory).catch(() => undefined)))
    return false;
  return (
    (await withFileLock(`${markerPath(socket)}.lock`, async () => {
      await rm(markerPath(socket), { force: true });
      const r = await controlCommand(
        socket,
        config.ssh,
        force ? "exit" : "stop",
      );
      return r.code === 0;
    })) ?? false
  );
}
