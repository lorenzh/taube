import { spawn } from "node:child_process";
import { type FileHandle, open, readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { HostConfig } from "./dispatch-defaults.ts";
import { type AdmissionRequest, muxQualification } from "./remote/admission.ts";
import {
  configIdentity,
  controlSocket,
  legacyBinding,
  liveIdentity,
  prepareControl,
} from "./remote/control.ts";
import { openMux } from "./remote/mux.ts";
import { muxReceiverEntry } from "./remote/mux-receiver.ts";
import {
  type Receive,
  type RelayFormat,
  relayOutput,
} from "./remote/relay-output.ts";
import {
  channelRefusalFix,
  type ProbeErrorCode,
  SshProbeError,
} from "./remote/ssh-errors.ts";

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
type Master = NonNullable<Awaited<ReturnType<typeof legacyBinding>>>;
export type SshHostConfig = HostConfig & { master?: Master | null };

export async function bindSshHost(config: HostConfig): Promise<SshHostConfig> {
  const base = muxQualification() ? undefined : controlSocket(config);
  return { ...config, master: base ? await legacyBinding(base) : null };
}

async function masterIsLive(config: HostConfig, master: Master) {
  try {
    if ((await readFile(master.marker, "utf8")) !== master.raw) return false;
    return !!(await liveIdentity(master.socket, config));
  } catch {
    return false;
  }
}

async function sshArgs(config: SshHostConfig, command: string) {
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  const master =
    config.master === undefined
      ? (await bindSshHost(config)).master
      : config.master;
  const transient = controlSocket(config, true);
  if (master) {
    if (!(await masterIsLive(config, master)))
      throw new SshProbeError("connection_lost", "connection_lost");
    // OpenSSH can fall back after a failed mux request with ControlMaster=no.
    options.push(
      "ControlMaster=no",
      "ControlPersist=no",
      master.socket.option,
      "ProxyCommand=false",
    );
  } else if (transient && (await prepareControl(transient)))
    options.push("ControlMaster=auto", transient.option, "ControlPersist=60");
  else options.push("ControlMaster=no", "ControlPath=none");
  const args = [
    ...options.flatMap((o) => ["-o", o]),
    "--",
    config.ssh,
    command,
  ];
  return { args, master };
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

export type HostErrorCode =
  | ProbeErrorCode
  | "invalid_host_info"
  | "incompatible_protocol"
  | "max_sessions_mismatch"
  | "preflight_failed";

async function transportError(
  config: HostConfig,
  master: Master | null | undefined,
  stderr: string,
) {
  const message = sshError(255, stderr, master);
  if (message === "ssh_channel_refused")
    return new SshProbeError(
      `${message}. ${channelRefusalFix.message}`,
      message,
    );
  if (master && !(await masterIsLive(config, master)))
    return new SshProbeError("connection_lost", "connection_lost");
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
async function probeCommand(
  config: SshHostConfig,
  command: string,
  deadline: number,
) {
  const { args, master } = await sshArgs(config, command);
  const result = await captureSsh(args, deadline);
  if (result.code === 255) {
    const error = await transportError(config, master, result.stderr);
    if (error) throw error;
  }
  return result;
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

function admittedSocket(config: HostConfig, request: AdmissionRequest) {
  if (!muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  if (request.signal?.aborted)
    throw new SshProbeError("connection_lost", "connection_lost");
  const socket = controlSocket(config);
  if (
    !socket ||
    config.ssh !== request.destination ||
    configIdentity(config) !== request.configIdentity
  )
    throw new SshProbeError("connection_lost", "connection_lost");
  return socket;
}

export async function sshProbe(
  config: SshHostConfig,
  tracking?: string[],
  admission?: AdmissionRequest,
  env: Record<string, string> = {},
) {
  const deadline = Date.now() + 3000;
  const vars = { ...env };
  if (tracking) vars.TAUBE_TRACK_SESSIONS = JSON.stringify(tracking);
  const command = remoteCommand(
    config,
    [...(admission ? [muxReceiverEntry] : []), "host-info", "--json"],
    vars,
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
  const bound =
    config.master === undefined ? await bindSshHost(config) : config;
  const r = await probeCommand(bound, command, deadline);
  if (r.code === 0) return r.stdout;
  // Releases before host protocol 1 reject host-info at command lookup.
  if (r.code === 1 && /taube: Expected .*See taube --help/.test(r.stderr)) {
    const version = await probeCommand(
      bound,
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
    probeErrorCode(config, r),
  );
}

function usesPromptStdin(argv: string[]) {
  return (
    (argv[0] === "dispatch" ||
      (argv[0] === "sessions" &&
        ["send", "resume", "continue"].includes(argv[1]))) &&
    !argv.some((arg) => /^--prompt(?:=|$)/.test(arg))
  );
}

type RelayOptions = {
  host: string;
  argv: string[];
  env: Record<string, string>;
  format: RelayFormat;
  file?: string | Buffer;
  receive?: Receive;
  admission?: AdmissionRequest;
};

function spawnRelay(args: string[], input?: number | Buffer) {
  const frames = Buffer.isBuffer(input) ? input : undefined;
  const descriptor = Buffer.isBuffer(input) ? undefined : input;
  const child = spawn("ssh", args, {
    stdio: [frames ? "pipe" : (descriptor ?? "inherit"), "pipe", "pipe"],
  });
  if (frames) {
    child.stdin?.on("error", () => {});
    child.stdin?.end(frames);
  }
  const done = new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  return { child, done, cancel: () => child.kill(), interrupted: () => false };
}

export async function prepareRelay(
  config: SshHostConfig,
  options: RelayOptions,
) {
  const { argv, env, admission, file } = options;
  const command = remoteCommand(
    config,
    admission ? [muxReceiverEntry, ...argv] : argv,
    env,
  );
  const start = admission
    ? prepareMuxRelay(config, admission, command, options)
    : await prepareSshRelay(config, command, options);
  // A Buffer carries binary attachment frames and goes to stdin directly.
  const input = typeof file === "string" ? await open(file) : undefined;
  return async () => {
    try {
      const { connection, onSshFailure } = start(input);
      return await relayOutputAndExit(connection, options, onSshFailure);
    } finally {
      await input?.close();
    }
  };
}

type StartRelay = (input?: FileHandle) => {
  connection: ReturnType<typeof spawnRelay> | ReturnType<typeof openMux>;
  onSshFailure?: (diagnostic: string) => Promise<void>;
};

// Binary attachment frames arrive as one Buffer instead of a caller file.
function frameStream(file: RelayOptions["file"]) {
  return Buffer.isBuffer(file) ? Readable.from([file]) : undefined;
}

function prepareMuxRelay(
  config: HostConfig,
  admission: AdmissionRequest,
  command: string,
  { argv, file }: RelayOptions,
): StartRelay {
  const socket = admittedSocket(config, admission);
  return (input) => ({
    connection: openMux(
      admission,
      socket,
      command,
      frameStream(file) ??
        input?.createReadStream({ autoClose: false }) ??
        (usesPromptStdin(argv) ? process.stdin : undefined),
    ),
  });
}

async function prepareSshRelay(
  config: SshHostConfig,
  command: string,
  { file }: RelayOptions,
): Promise<StartRelay> {
  const { args, master } = await sshArgs(config, command);
  return (input) => ({
    connection: spawnRelay(args, Buffer.isBuffer(file) ? file : input?.fd),
    async onSshFailure(diagnostic: string) {
      throw (
        (await transportError(config, master, diagnostic)) ??
        new SshProbeError(
          sshError(255, diagnostic),
          connectionErrorCode(diagnostic),
        )
      );
    },
  });
}

async function relayOutputAndExit(
  {
    child,
    done,
    cancel,
    interrupted,
  }: ReturnType<typeof spawnRelay> | ReturnType<typeof openMux>,
  { host, argv, format, receive }: RelayOptions,
  onSshFailure?: (diagnostic: string) => Promise<void>,
) {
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
      relayOutput(stdout, {
        format,
        host,
        argv,
        receive,
        interrupted,
        writeLine: (line) => console.log(line),
      }),
    ]);
    if (code === 255) await onSshFailure?.(diagnostic);
    return code ?? 1;
  } finally {
    process.stdout.off("close", cancel);
    if (child.exitCode === null) cancel();
  }
}
