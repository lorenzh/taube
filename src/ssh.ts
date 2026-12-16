import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { HostConfig } from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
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
    option: `ControlPath="${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`,
  };
}
async function controlPath(config: HostConfig) {
  return (await controlSocket(config))?.option;
}
async function sshArgs(config: HostConfig, command: string, strict = false) {
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  if (strict) options.push("StrictHostKeyChecking=yes");
  const control = await controlPath(config);
  if (!control) options.push("ControlMaster=no", "ControlPath=none");
  else options.push("ControlMaster=auto", control, "ControlPersist=60");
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

export async function sshProbe(
  config: HostConfig,
  tracking: string[],
  env: Record<string, string> = {},
) {
  const deadline = Date.now() + 3000;
  const command = remoteCommand(config, ["host-info", "--json"], {
    ...env,
    ...(tracking.length && {
      TAUBE_TRACK_SESSIONS: JSON.stringify(tracking),
    }),
  });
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
// Marks a master that `taube hosts connect` opened, as opposed to the
// short-lived master a batch probe leaves behind.
const markerPath = (socket: string) => `${socket}.connected`;
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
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
  const marker = markerPath(socket.path);
  const check = await runSsh(
    ["-o", socket.option, "-O", "check", "--", config.ssh],
    false,
  );
  if (check.code === 0) {
    if (await exists(marker)) return "already_connected" as const;
    // A probe master with a 60-second idle limit holds the socket. Stop it
    // from accepting new sessions; its running sessions finish.
    await runSsh(["-o", socket.option, "-O", "stop", "--", config.ssh], false);
  }
  await rm(marker, { force: true });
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
  await writeFile(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
  return "connected" as const;
}
/**
 * Closes the master connection. Without `force`, running sessions finish
 * and the master exits after them; with `force`, they end at once.
 */
export async function sshDisconnect(config: HostConfig, force = false) {
  const socket = await controlSocket(config);
  if (!socket) return false;
  await rm(markerPath(socket.path), { force: true });
  const r = await runSsh(
    ["-o", socket.option, "-O", force ? "exit" : "stop", "--", config.ssh],
    false,
  );
  return r.code === 0;
}
