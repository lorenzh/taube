// Runs bounded SSH probes and classifies transport failures.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { HostConfig } from "../dispatch-defaults.ts";
import { isManagedDestination, muxQualification } from "./admission.ts";
import {
  controlSocket,
  legacyBinding,
  liveIdentity,
  prepareControl,
} from "./control.ts";
import {
  channelRefusalFix,
  type ProbeErrorCode,
  SshProbeError,
} from "./ssh-errors.ts";

export const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
type Master = NonNullable<Awaited<ReturnType<typeof legacyBinding>>>;
export type SshHostConfig = HostConfig & { master?: Master | null };

export async function bindSshHost(config: HostConfig): Promise<SshHostConfig> {
  const base =
    muxQualification() && isManagedDestination(config.ssh)
      ? undefined
      : controlSocket(config, false, "explicit");
  // Binding metadata must not become part of the persisted host identity.
  const bound: SshHostConfig = { ...config };
  Object.defineProperty(bound, "master", {
    value: base ? await legacyBinding(base) : null,
  });
  return bound;
}

async function masterIsLive(config: HostConfig, master: Master) {
  try {
    if ((await readFile(master.marker, "utf8")) !== master.raw) return false;
    return !!(await liveIdentity(master.socket, config));
  } catch {
    return false;
  }
}

export async function sshArgs(
  config: SshHostConfig,
  command: string,
  isolated = false,
) {
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  let master = isolated ? null : config.master;
  if (master === undefined) master = (await bindSshHost(config)).master;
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
  } else if (!isolated && transient && (await prepareControl(transient)))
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

export async function boundedText(
  stream: Readable,
  limit: number,
  stop: () => void,
) {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) {
      stop();
      continue;
    }
    buffers.push(chunk);
  }
  return Buffer.concat(buffers).toString("utf8");
}

export async function probeCommand(
  config: HostConfig,
  command: string,
  deadline: number,
  options: { isolated?: boolean } = {},
) {
  const { args, master } = await sshArgs(config, command, options.isolated);
  if (Date.now() >= deadline)
    throw new SshProbeError("probe timeout", "timeout");
  const child = spawn("ssh", args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let timedOut = false;
  let overflow = false;
  const stop = () => {
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    } else child.kill("SIGKILL");
  };
  const timer = setTimeout(
    () => {
      timedOut = true;
      stop();
    },
    Math.max(1, deadline - Date.now()),
  );
  const limit = () => {
    overflow = true;
    stop();
  };
  try {
    const [stdout, stderr, code] = await Promise.all([
      boundedText(child.stdout, 256 * 1024, limit),
      boundedText(child.stderr, 64 * 1024, limit),
      new Promise<number | null>((resolve, reject) =>
        child.once("error", reject).once("close", resolve),
      ),
    ]);
    if (code === 255 && !timedOut && !overflow) {
      const error = await transportError(config, master, stderr);
      if (error) throw error;
    }
    return { code, stderr, stdout, timedOut, overflow };
  } finally {
    clearTimeout(timer);
  }
}
export type Probe = Awaited<ReturnType<typeof probeCommand>>;

export function sshError(
  code: number | null,
  stderr: string,
  master?: Master | null,
) {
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

export async function transportError(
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

export function connectionErrorCode(stderr: string): ProbeErrorCode {
  const keyError = hostKeyError(stderr);
  if (keyError) return keyError;
  if (/Permission denied \(|Too many authentication failures/i.test(stderr))
    return "auth_required";
  if (/(?:connection|operation) timed out/i.test(stderr)) return "timeout";
  return "unreachable";
}

export async function probeEnvironment(
  config: SshHostConfig,
  command: string,
  deadline: number,
) {
  const reply = await probeCommand(config, command, deadline, {
    isolated: !config.master,
  });
  if (reply.timedOut) throw new SshProbeError("probe timeout", "timeout");
  if (reply.overflow)
    throw new SshProbeError(
      "Probe output exceeded its limit",
      "invalid_host_info",
    );
  if (reply.code === 255) {
    const code = connectionErrorCode(reply.stderr);
    throw new SshProbeError(code, code);
  }
  return reply;
}
