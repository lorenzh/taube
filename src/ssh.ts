import { spawn } from "node:child_process";
import { lstat, open, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import type { HostConfig } from "./dispatch-defaults.ts";
import {
  type AdmissionRequest,
  muxQualification,
  qualifiedSshLauncher,
} from "./remote/admission.ts";
import {
  configIdentity,
  controlCommand,
  controlSocket,
  inspectConnection,
  liveIdentity,
  markerPath,
  prepareControl,
  publishApproval,
} from "./remote/control.ts";
import { launchMux, openMux, stopMux } from "./remote/mux.ts";
import { muxReceiverEntry } from "./remote/mux-receiver.ts";
import { withFileLock } from "./session-lease.ts";

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
async function sshArgs(config: HostConfig, command: string, strict = false) {
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  if (strict) options.push("StrictHostKeyChecking=yes");
  const explicit = muxQualification() ? undefined : controlSocket(config);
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

function admittedSocket(config: HostConfig, request: AdmissionRequest) {
  if (!muxQualification()) throw new Error("admission_unsupported");
  if (request.signal?.aborted) throw new Error("connection_lost");
  const socket = controlSocket(config);
  if (
    !socket ||
    config.ssh !== request.destination ||
    configIdentity(config) !== request.configIdentity
  )
    throw new Error("connection_lost");
  return socket;
}

export async function sshProbe(
  config: HostConfig,
  tracking?: string[],
  admission?: AdmissionRequest,
) {
  const deadline = Date.now() + 3000;
  const command = remoteCommand(
    config,
    [...(admission ? [muxReceiverEntry] : []), "host-info", "--json"],
    tracking ? { TAUBE_TRACK_SESSIONS: JSON.stringify(tracking) } : {},
  );
  if (admission) {
    const { child, done } = openMux(
      admission,
      admittedSocket(config, admission),
      command,
    );
    const [stdout, stderr, code] = await Promise.all([
      text(child.stdout as Readable),
      text(child.stderr as Readable),
      done,
    ]);
    if (code === 0) return stdout;
    throw new SshProbeError(
      stderr.trim() || `receiver exited ${code}`,
      config.command ? "remote_command_failed" : "taube_failed",
    );
  }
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
  options: { receive?: Receive; interrupted: () => boolean },
) {
  if (format === "raw") {
    if (!options.interrupted()) stdout.pipe(process.stdout, { end: false });
    else stdout.resume();
    await finished(stdout, { cleanup: true });
    return;
  }
  const emit = async (s: string) => {
    if (options.interrupted() || !s.trim()) return;
    const tagged = tag(
      JSON.parse(s),
      host,
      argv[0] === "sessions" && argv[1] === "turns",
    );
    const value = options.receive ? await options.receive(tagged) : tagged;
    if (!options.interrupted() && value !== undefined)
      console.log(JSON.stringify(value));
  };
  if (format === "json") await emit(await text(stdout));
  else
    for await (const line of createInterface({ input: stdout }))
      await emit(line);
}

function usesPromptStdin(argv: string[]) {
  return (
    argv[0] === "sessions" &&
    ["send", "resume", "continue"].includes(argv[1]) &&
    !argv.some((arg) => /^--prompt(?:=|$)/.test(arg))
  );
}

async function startRelay(
  config: HostConfig,
  argv: string[],
  env: Record<string, string>,
  options: { file?: string; admission?: AdmissionRequest },
) {
  const { admission, file } = options;
  const input = file === undefined ? undefined : await open(file);
  const closeInput = () => input?.close();
  try {
    if (admission) {
      const command = remoteCommand(config, [muxReceiverEntry, ...argv], env);
      const prompt =
        input?.createReadStream({ autoClose: false }) ??
        (usesPromptStdin(argv) ? process.stdin : undefined);
      return {
        ...openMux(
          admission,
          admittedSocket(config, admission),
          command,
          prompt,
        ),
        closeInput,
        mediated: true,
      };
    }
    const args = await sshArgs(config, remoteCommand(config, argv, env));
    const child = spawn("ssh", args, {
      stdio: [input?.fd ?? "inherit", "pipe", "pipe"],
    });
    const done = new Promise<number | null>((resolve, reject) =>
      child.once("error", reject).once("close", resolve),
    );
    return {
      child,
      done,
      cancel: () => child.kill(),
      closeInput,
      mediated: false,
      interrupted: () => false,
    };
  } catch (error) {
    await closeInput();
    throw error;
  }
}

export async function relay(
  config: HostConfig,
  host: string,
  argv: string[],
  env: Record<string, string>,
  format: "raw" | "json" | "lines",
  file?: string,
  receive?: Receive,
  admission?: AdmissionRequest,
) {
  const { child, done, cancel, closeInput, mediated, interrupted } =
    await startRelay(config, argv, env, { file, admission });
  const stdout = child.stdout;
  if (!stdout || !child.stderr) throw new Error("Missing SSH output pipes");
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-8192);
    process.stderr.write(chunk);
  });
  process.stdout.once("close", cancel);

  try {
    const [code] = await Promise.all([
      done,
      relayOutput(stdout, format, host, argv, { receive, interrupted }),
    ]);
    if (!mediated && code === 255) throw new Error(sshError(code, diagnostic));
    return code ?? 1;
  } finally {
    process.stdout.off("close", cancel);
    if (child.exitCode === null) cancel();
    await closeInput();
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
    if (muxQualification()) {
      if (!qualifiedSshLauncher()) throw new Error("admission_unsupported");
      await stopMux(muxContext(config, socket, 3000), false);
      await launchMux(muxContext(config, socket, 90_000), persist, [
        "ssh",
        "-o",
        "BatchMode=no",
        "-o",
        "ControlPersist=no",
        "-o",
        "ForkAfterAuthentication=no",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "-MN",
        "--",
        config.ssh,
      ]);
      return "connected" as const;
    }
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
function muxContext(
  config: HostConfig,
  socket: NonNullable<ReturnType<typeof controlSocket>>,
  budget: number,
) {
  return {
    socket,
    destination: config.ssh,
    configIdentity: configIdentity(config),
    deadline: Date.now() + budget,
  };
}
export async function sshDisconnect(config: HostConfig, force = false) {
  const socket = controlSocket(config);
  if (!socket || !(await lstat(socket.directory).catch(() => undefined)))
    return false;
  return (
    (await withFileLock(`${markerPath(socket)}.lock`, async () => {
      if (muxQualification())
        return stopMux(muxContext(config, socket, 3000), force);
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
