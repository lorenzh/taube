import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  type FileHandle,
  mkdir,
  open,
  readFile,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { HostConfig } from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";
import { withFileLock } from "./session-lease.ts";
import { publishJson } from "./sessions.ts";

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
const socketOption = (path: string) =>
  `ControlPath="${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
// The control socket path for a destination, or undefined when the path
// is too long for a Unix socket.
async function controlSocket(config: HostConfig) {
  const directory = join(taubeHome(), "ssh");
  const path = join(
    directory,
    createHash("sha256").update(config.ssh).digest("hex").slice(0, 20),
  );
  if (Buffer.byteLength(path) + 17 > (process.platform === "linux" ? 107 : 103))
    return undefined;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  return {
    path,
    option: socketOption(path),
  };
}
const markerPath = (socket: string) => `${socket}.connected`;
type Master = { marker: string; binding: string; path: string; option: string };
export type SshHostConfig = HostConfig & { master?: Master | null };
async function readBinding(marker: string) {
  try {
    return await readFile(marker, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
async function connectedMaster(config: HostConfig) {
  const socket = await controlSocket(config);
  if (!socket) return null;
  const marker = markerPath(socket.path);
  const binding = await readBinding(marker);
  if (!binding) return null;
  const name = binding.trim().replace(/^"|"$/g, "");
  // Older markers stored a timestamp and used the batch socket.
  const path = /^[a-f0-9]{20}$/.test(name)
    ? join(dirname(socket.path), name)
    : socket.path;
  return { marker, binding, path, option: socketOption(path) };
}
export async function bindSshHost(config: HostConfig): Promise<SshHostConfig> {
  return { ...config, master: await connectedMaster(config) };
}
async function sshArgs(
  config: SshHostConfig,
  argv: string[],
  env: Record<string, string>,
  deadline: number,
) {
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  const master =
    config.master === undefined ? await connectedMaster(config) : config.master;
  if (master) {
    if (!(await masterIsLive(config, master, deadline)))
      throw new SshProbeError("connection_lost", "connection_lost");
    // OpenSSH can fall back even with ControlMaster=no when a mux request fails.
    // Deny the new transport before it can connect or submit the command.
    options.push("ControlMaster=no", master.option, "ProxyCommand=false");
  } else {
    const socket = await controlSocket(config);
    if (socket)
      options.push("ControlMaster=auto", socket.option, "ControlPersist=60");
    else options.push("ControlMaster=no", "ControlPath=none");
  }
  const vars = Object.entries(env).map(([k, v]) => `${k}=${quote(v)}`);
  const args = [
    ...options.flatMap((o) => ["-o", o]),
    "--",
    config.ssh,
    [...vars, ...[...(config.command ?? ["taube"]), ...argv].map(quote)].join(
      " ",
    ),
  ];
  return { args, master };
}
export const channelRefusalFix = {
  message:
    "Free a channel, use --detach for dispatches, batch waits, or ask the host administrator to review MaxSessions.",
  command: null,
};
function sshError(code: number | null, stderr: string, master?: Master | null) {
  if (
    master &&
    code === 255 &&
    /^mux_client_request_session: session request failed: Session open refused by peer\r?$/m.test(
      stderr,
    )
  )
    return "ssh_channel_refused";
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
  | "taube_failed"
  | "ssh_channel_refused"
  | "connection_lost";

export type HostErrorCode =
  | ProbeErrorCode
  | "invalid_host_info"
  | "incompatible_protocol"
  | "max_sessions_mismatch"
  | "admission_unsupported"
  | "preflight_failed";

export class SshProbeError extends Error {
  readonly errorCode: ProbeErrorCode;
  constructor(message: string, errorCode: ProbeErrorCode) {
    super(message);
    this.errorCode = errorCode;
  }
}

async function captureSsh(args: string[], deadline: number) {
  const child = spawn("ssh", args, {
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
async function masterIsLive(
  config: HostConfig,
  master: Master,
  deadline: number,
) {
  if (
    (await readBinding(master.marker)) !== master.binding ||
    Date.now() >= deadline
  )
    return false;
  const result = await checkMaster(config, master.option, deadline);
  return result.code === 0;
}
function checkMaster(config: HostConfig, option: string, deadline: number) {
  return captureSsh(["-o", option, "-O", "check", "--", config.ssh], deadline);
}
async function probeCommand(
  config: SshHostConfig,
  argv: string[],
  env: Record<string, string>,
  deadline: number,
) {
  const { args, master } = await sshArgs(config, argv, env, deadline);
  const result = await captureSsh(args, deadline);
  if (
    result.code === 255 &&
    master &&
    sshError(result.code, result.stderr, master) !== "ssh_channel_refused" &&
    !(await masterIsLive(config, master, deadline))
  )
    throw new SshProbeError("connection_lost", "connection_lost");
  return result;
}
type Probe = Awaited<ReturnType<typeof captureSsh>>;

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

function connectionErrorCode(stderr: string): ProbeErrorCode {
  const keyError = hostKeyError(stderr);
  if (keyError) return keyError;
  if (/Permission denied \(|Too many authentication failures/i.test(stderr))
    return "auth_required";
  if (/(?:connection|operation) timed out/i.test(stderr)) return "timeout";
  return "unreachable";
}

// The bounded POSIX probe in #263 will supply lookup evidence independent
// of the exit status and diagnostic text from executing the launcher.
export type ProbeEvidence = Pick<Probe, "code" | "stderr" | "timedOut"> & {
  defaultLauncher?: "absent" | "present";
};

export function probeErrorCode(
  config: HostConfig,
  evidence: ProbeEvidence,
): ProbeErrorCode {
  if (evidence.timedOut) return "timeout";
  if (evidence.code === 255) return connectionErrorCode(evidence.stderr);
  if (config.command) return "remote_command_failed";
  if (evidence.defaultLauncher === "absent") return "taube_missing";
  return "taube_failed";
}

export async function sshProbe(
  config: SshHostConfig,
  tracking: string[],
  env: Record<string, string> = {},
) {
  const bound =
    config.master === undefined ? await bindSshHost(config) : config;
  const deadline = Date.now() + 3000;
  const vars = { ...env };
  if (tracking.length) vars.TAUBE_TRACK_SESSIONS = JSON.stringify(tracking);
  const r = await probeCommand(bound, ["host-info", "--json"], vars, deadline);
  if (r.code === 0) return r.stdout;
  // Releases before host protocol 1 reject host-info at command lookup.
  if (r.code === 1 && /taube: Expected .*See taube --help/.test(r.stderr)) {
    const version = await probeCommand(bound, ["--version"], {}, deadline);
    if (version.code === 0)
      return JSON.stringify({
        protocolVersion: 0,
        taubeVersion: version.stdout.trim(),
      });
  }
  const message = sshError(r.code, r.stderr || "probe timeout", bound.master);
  throw new SshProbeError(
    message,
    message === "ssh_channel_refused" ? message : probeErrorCode(bound, r),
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
type RelayFormat =
  | "raw"
  | "json"
  | "lines"
  | { sink: (stdout: Readable) => Promise<void> };

async function relayOutput(
  stdout: Readable,
  format: RelayFormat,
  host: string,
  argv: string[],
  receive?: Receive,
) {
  if (typeof format === "object") return await format.sink(stdout);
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

type RelayOptions = {
  host: string;
  argv: string[];
  env: Record<string, string>;
  format: RelayFormat;
  file?: string | Buffer;
  receive?: Receive;
};

export async function prepareRelay(
  config: SshHostConfig,
  options: RelayOptions,
) {
  const transport = await sshArgs(
    config,
    options.argv,
    options.env,
    Date.now() + 3000,
  );
  // A Buffer carries binary attachment frames and goes to stdin directly.
  const input =
    typeof options.file === "string" ? await open(options.file) : undefined;
  return async () => {
    try {
      return await relay(config, transport, options, input);
    } finally {
      await input?.close();
    }
  };
}

async function relay(
  config: SshHostConfig,
  { args, master }: Awaited<ReturnType<typeof sshArgs>>,
  { host, argv, format, file, receive }: RelayOptions,
  input?: FileHandle,
) {
  const child = spawn("ssh", args, {
    stdio: [
      Buffer.isBuffer(file) ? "pipe" : (input?.fd ?? "inherit"),
      "pipe",
      "pipe",
    ],
  });
  if (Buffer.isBuffer(file)) {
    child.stdin?.on("error", () => {});
    child.stdin?.end(file);
  }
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
    if (code === 255) {
      const error = sshError(code, diagnostic, master);
      if (error === "ssh_channel_refused")
        throw new Error(`${error}. ${channelRefusalFix.message}`);
      if (master && !(await masterIsLive(config, master, Date.now() + 3000)))
        throw new SshProbeError("connection_lost", "connection_lost");
      throw new Error(error);
    }
    return code ?? 1;
  } finally {
    process.stdout.off("close", stop);
    if (child.exitCode === null) child.kill();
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
const tooLong =
  "The Taube home path is too long for an SSH control socket; set LOSOFT_TAUBE_HOME to a shorter path.";
/**
 * Opens a persistent SSH master connection on the control socket that every
 * later batch-mode call reuses. OpenSSH runs without BatchMode here, so it
 * can ask for a key passphrase, a password, a second factor or a host key.
 * `persist` is an OpenSSH time or "yes" for no idle limit.
 */
export async function sshConnect(config: HostConfig, persist: string) {
  const socket = await controlSocket(config);
  if (!socket) throw new Error(tooLong);
  const status = await withFileLock(`${markerPath(socket.path)}.lock`, () =>
    connectMaster(config, persist, socket),
  );
  if (!status) throw new Error("Could not lock SSH connection state");
  return status;
}
async function connectMaster(
  config: HostConfig,
  persist: string,
  socket: { path: string; option: string },
) {
  const marker = markerPath(socket.path);
  const existing = await connectedMaster(config);
  if (existing) {
    const result = await checkMaster(
      config,
      existing.option,
      Date.now() + 3000,
    );
    if (result.code === 0) return "already_connected" as const;
    // A timeout or another control error can leave the master alive.
    if (
      result.code !== 255 ||
      !/^Control socket connect\([^\r\n]*\): (No such file or directory|Connection refused)\r?$/m.test(
        result.stderr,
      )
    )
      throw new Error(
        `Could not verify the existing SSH master. ${result.stderr.trim()}`,
      );
    // Only explicit sockets are private to this binding. A batch probe can
    // recreate the canonical socket at any time.
    if (existing.path !== socket.path) await rm(existing.path, { force: true });
  }
  const check = await runSsh(
    ["-o", socket.option, "-O", "check", "--", config.ssh],
    false,
  );
  if (check.code === 0) {
    // A probe master with a 60-second idle limit holds the socket. Stop it
    // from accepting new sessions; its running sessions finish.
    await runSsh(["-o", socket.option, "-O", "stop", "--", config.ssh], false);
  }
  // Give each explicit connection its own socket so an in-flight operation
  // holding an older binding cannot open a channel on its replacement.
  const name = randomBytes(10).toString("hex");
  const option = socketOption(join(dirname(socket.path), name));
  const r = await runSsh(
    [
      "-o",
      "BatchMode=no",
      "-o",
      "ControlMaster=yes",
      "-o",
      option,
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
  await publishJson(marker, name);
  return "connected" as const;
}
/**
 * Closes the master connection. Without `force`, running sessions finish
 * and the master exits after them; with `force`, they end at once.
 */
export async function sshDisconnect(config: HostConfig, force = false) {
  const socket = await controlSocket(config);
  if (!socket) return false;
  return (
    (await withFileLock(`${markerPath(socket.path)}.lock`, () =>
      disconnectMaster(config, socket, force),
    )) ?? false
  );
}
async function disconnectMaster(
  config: HostConfig,
  socket: { path: string; option: string },
  force: boolean,
) {
  const existing = await connectedMaster(config);
  const r = await runSsh(
    [
      "-o",
      existing?.option ?? socket.option,
      "-O",
      force ? "exit" : "stop",
      "--",
      config.ssh,
    ],
    false,
  );
  if (r.code === 0 && existing) await rm(existing.marker, { force: true });
  return r.code === 0;
}
