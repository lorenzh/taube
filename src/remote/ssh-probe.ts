// Runs bounded SSH probes and classifies transport failures.
import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { HostConfig } from "../dispatch-defaults.ts";
import { isManagedDestination, muxQualification } from "./admission.ts";
import { controlSocket, prepareControl } from "./control.ts";

export const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
export async function sshArgs(
  config: HostConfig,
  command: string,
  strict = false,
  reuseExplicit = true,
) {
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  if (strict) options.push("StrictHostKeyChecking=yes");
  if (!reuseExplicit)
    return [
      ...options.flatMap((o) => ["-o", o]),
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "--",
      config.ssh,
      command,
    ];
  const explicit =
    isManagedDestination(config.ssh) && muxQualification()
      ? undefined
      : controlSocket(config, false, "explicit");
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

export type ProbeErrorCode =
  | "auth_required"
  | "host_key_unknown"
  | "host_key_changed"
  | "host_key_verification_failed"
  | "timeout"
  | "unreachable"
  | "taube_missing"
  | "remote_command_failed"
  | "taube_failed"
  | "admission_unsupported"
  | "connection_lost"
  | "invalid_host_info"
  | "incompatible_protocol"
  | "inspection_unsupported"
  | "node_missing"
  | "node_too_old"
  | "unsupported_remote_platform"
  | "check_superseded"
  | "check_in_progress"
  | "launch_state_failed"
  | "ssh_channel_refused"
  | "mux_request_refused"
  | "ssh_operation_uncertain";

export class SshProbeError extends Error {
  readonly errorCode: ProbeErrorCode;
  constructor(message: string, errorCode: ProbeErrorCode) {
    super(message);
    this.errorCode = errorCode;
  }
}

export async function probeCommand(
  config: HostConfig,
  command: string,
  deadline: number,
  options: { strict?: boolean; isolated?: boolean } = {},
) {
  const args = await sshArgs(
    config,
    command,
    options.strict,
    !options.isolated,
  );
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
    return { code, stderr, stdout, timedOut, overflow };
  } finally {
    clearTimeout(timer);
  }
}
export type Probe = Awaited<ReturnType<typeof probeCommand>>;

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

export async function connectionErrorCode(
  config: HostConfig,
  stderr: string,
  deadline: number,
  isolated = false,
): Promise<ProbeErrorCode> {
  const keyError = hostKeyError(stderr);
  // Batch mode can omit the reason for a failed host-key check. Strict
  // checking supplies it without accepting a key during diagnosis.
  if (keyError === "host_key_verification_failed" && Date.now() < deadline) {
    const strict = await probeCommand(config, ":", deadline, {
      strict: true,
      isolated,
    });
    if (strict.code === 255) return hostKeyError(strict.stderr) ?? keyError;
  }
  if (keyError) return keyError;
  if (/Permission denied \(|Too many authentication failures/i.test(stderr))
    return "auth_required";
  if (/(?:connection|operation) timed out/i.test(stderr)) return "timeout";
  return "unreachable";
}

export async function probeEnvironment(
  config: HostConfig,
  command: string,
  deadline: number,
) {
  const reply = await probeCommand(config, command, deadline, {
    isolated: true,
  });
  if (reply.timedOut) throw new SshProbeError("probe timeout", "timeout");
  if (reply.overflow)
    throw new SshProbeError(
      "Probe output exceeded its limit",
      "invalid_host_info",
    );
  if (reply.code === 255) {
    const code = await connectionErrorCode(
      config,
      reply.stderr,
      deadline,
      true,
    );
    throw new SshProbeError(code, code);
  }
  return reply;
}
