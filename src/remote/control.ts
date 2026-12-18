// Resolves SSH control paths and checks explicit approval without writing state.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HostConfig } from "../dispatch-defaults.ts";
import { taubeHome } from "../home.ts";
import { publishJson } from "../sessions.ts";
import { isRecord } from "../shared/record.ts";
import {
  detachedLaunch,
  generationPattern,
  muxExecutable,
  muxQualification,
  muxSsh,
} from "./admission.ts";

// Isolate explicit approval from both batch fallback and older clients. A
// caller that inspects a legacy master names its mode instead of the default.
export function controlSocket(
  config: HostConfig,
  transient = false,
  mode = muxQualification() ? detachedLaunch : "explicit",
) {
  const directory = join(taubeHome(), "ssh");
  const key = JSON.stringify([transient ? "transient" : mode, config.ssh]);
  const path = join(
    directory,
    createHash("sha256").update(key).digest("hex").slice(0, 20),
  );
  if (
    process.platform === "win32" ||
    Buffer.byteLength(path) + 17 > (process.platform === "linux" ? 107 : 103)
  )
    return undefined;
  return socketAt(directory, path);
}

function socketAt(directory: string, path: string) {
  return {
    directory,
    path,
    option: `ControlPath="${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`,
  };
}

export type Socket = NonNullable<ReturnType<typeof controlSocket>>;
export const markerPath = (socket: Socket) => `${socket.path}.connected`;
const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

export async function legacyBinding(base: Socket) {
  const marker = markerPath(base);
  const raw = await readFile(marker, "utf8").catch((error) => {
    if (!missing(error)) throw error;
  });
  if (raw === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {}
  const name = isRecord(value) ? value.socketName : value;
  const socket =
    typeof name === "string" && /^[a-f0-9]{20}$/.test(name)
      ? socketAt(base.directory, join(base.directory, name))
      : base;
  return { marker, raw, socket };
}

export function newLegacySocket(base: Socket) {
  const name = randomBytes(10).toString("hex");
  return { name, socket: socketAt(base.directory, join(base.directory, name)) };
}

// WSL mounts Windows volumes through DrvFs or 9P, where OpenSSH cannot keep
// a usable control socket. Named so that a check can assert the magic numbers.
export const socketlessFilesystems = { drvFs: 0x53464846, v9fs: 0x01021997 };

export function socketCapableFilesystem(type: number) {
  return !Object.values(socketlessFilesystems).includes(type);
}

export async function supportsSockets(directory: string): Promise<boolean> {
  try {
    return socketCapableFilesystem((await statfs(directory)).type);
  } catch (error) {
    if (missing(error) && directory !== dirname(directory))
      return supportsSockets(dirname(directory));
    throw error;
  }
}

export async function prepareControl(socket: Socket) {
  if (!(await supportsSockets(socket.directory))) return false;
  await mkdir(socket.directory, { recursive: true, mode: 0o700 });
  await chmod(socket.directory, 0o700);
  return true;
}

export function controlCommand(
  socket: Socket,
  destination: string,
  action: "check" | "stop" | "exit",
) {
  return new Promise<{ code: number | string; stderr: string }>((resolve) => {
    // Mux control does not need destination configuration or local commands.
    execFile(
      muxQualification() ? muxSsh : "ssh",
      ["-F", "/dev/null", "-o", socket.option, "-O", action, "--", destination],
      { timeout: 500, killSignal: "SIGKILL", maxBuffer: 8192 },
      (error, _stdout, stderr) =>
        resolve({ code: error?.code ?? (error ? "failed" : 0), stderr }),
    );
  });
}

async function socketIdentity(socket: Socket) {
  const info = await lstat(socket.path, { bigint: true }).catch((error) => {
    if (!missing(error)) throw error;
  });
  if (!info) return null;
  if (!info.isSocket() || info.uid !== BigInt(process.getuid?.() ?? -1))
    throw new Error("Unverified control socket");
  return {
    legacy: [info.dev, info.ino, info.birthtimeNs, info.ctimeNs].join(":"),
    detached: [info.dev, info.ino, info.ctimeNs].join(":"),
  };
}

async function processIdentity(pid: string) {
  if (process.platform !== "linux") return pid;
  const [boot, stat] = await Promise.all([
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    readFile(`/proc/${pid}/stat`, "utf8"),
  ]);
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (!/^[0-9]+$/.test(fields[19] ?? "") || ["Z", "X"].includes(fields[0]))
    throw new Error("Unverified control process");
  return `${boot.trim()}:${pid}:${fields[19]}`;
}

export async function liveIdentity(socket: Socket, config: HostConfig) {
  const before = await socketIdentity(socket);
  if (!before) return null;
  const { code, stderr } = await controlCommand(socket, config.ssh, "check");
  if (
    code === 255 &&
    /^(?:Control socket connect\([^\r\n]*\): (?:No such file or directory|Connection refused))\s*$/.test(
      stderr,
    )
  )
    return null;
  const pid = /^Master running \(pid=([1-9][0-9]*)\)\r?\n?$/.exec(stderr)?.[1];
  if (code !== 0 || !pid) throw new Error("SSH control check failed");
  const peer = await processIdentity(pid);
  if (before.legacy !== (await socketIdentity(socket))?.legacy)
    throw new Error("Control socket changed during check");
  return { socket: before, peer, pid };
}

export const configIdentity = (config: HostConfig) =>
  createHash("sha256").update(JSON.stringify(config)).digest("hex");

async function approvedGeneration(
  base: Socket,
  config: HostConfig,
  identity: NonNullable<Awaited<ReturnType<typeof liveIdentity>>>,
) {
  const path = markerPath(base);
  const marker = await lstat(path).catch((error) => {
    if (!missing(error)) throw error;
  });
  if (
    !marker?.isFile() ||
    marker.uid !== process.getuid?.() ||
    marker.mode & 0o077
  )
    return null;
  const value: unknown = await readFile(path, "utf8")
    .then((raw) => {
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    })
    .catch((error) => {
      if (!missing(error)) throw error;
    });
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.configIdentity !== configIdentity(config) ||
    value.destination !== config.ssh ||
    value.peer !== identity.peer ||
    value.socket !==
      identity.socket[muxQualification() ? "detached" : "legacy"] ||
    typeof value.generation !== "string" ||
    !generationPattern.test(value.generation)
  )
    return null;
  const executable = muxExecutable();
  if (executable) {
    if (
      value.launch !== detachedLaunch ||
      value.executable !== executable.inode
    )
      return null;
    const actual = await stat(`/proc/${identity.pid}/exe`, { bigint: true });
    if (`${actual.dev}:${actual.ino}` !== executable.inode) return null;
  }
  return value.generation;
}

export async function publishApproval(
  base: Socket,
  socket: Socket,
  config: HostConfig,
  socketName: string,
) {
  const identity = await liveIdentity(socket, config);
  if (!identity)
    throw new Error("SSH master could not be verified after startup");
  await publishJson(markerPath(base), {
    schemaVersion: 1,
    destination: config.ssh,
    configIdentity: configIdentity(config),
    generation: randomBytes(24).toString("hex"),
    peer: identity.peer,
    socket: identity.socket.legacy,
    socketName,
  });
}

export async function inspectConnection(config?: HostConfig) {
  const empty = {
    connection: null,
    connectionErrorCode: null,
    masterGeneration: null,
  };
  if (!config) return empty;
  const base = controlSocket(config);
  try {
    if (!base || !(await supportsSockets(base.directory)))
      return { ...empty, connectionErrorCode: "multiplexing_unsupported" };
    const binding = muxQualification() ? null : await legacyBinding(base);
    const socket = binding?.socket ?? base;
    const identity = await liveIdentity(socket, config);
    const generation =
      identity && (await approvedGeneration(base, config, identity));
    return {
      ...empty,
      connection: generation ? ("open" as const) : ("none" as const),
      masterGeneration: generation,
    };
  } catch {
    return { ...empty, connectionErrorCode: "connection_check_failed" };
  }
}
