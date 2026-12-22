import { spawn } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HostConfig } from "../dispatch-defaults.ts";
import { withFileLock } from "../session-lease.ts";
import {
  managedSshArgs,
  muxQualification,
  qualificationBuild,
} from "./admission.ts";
import {
  configIdentity,
  controlCommand,
  controlSocket,
  inspectConnection,
  legacyBinding,
  liveIdentity,
  markerPath,
  newLegacySocket,
  prepareControl,
  publishApproval,
} from "./control.ts";
import {
  agentTraceOptions,
  authenticationLines,
  type KeyAgent,
  type KeyConsent,
  loginMethod,
  prepareKeyAgent,
  readEvidence,
} from "./key-agent.ts";
import { launchMux, stopMux } from "./mux.ts";
import { SshProbeError } from "./ssh-errors.ts";
import { boundedText, connectionErrorCode } from "./ssh-probe.ts";

async function runSsh(args: string[], observe: boolean) {
  const child = spawn("ssh", args, {
    stdio: observe ? ["inherit", "inherit", "pipe"] : "inherit",
  });
  let truncated = false;
  const stderr = child.stderr
    ? boundedText(child.stderr, 256 * 1024, () => {
        truncated = true;
      }).catch(() => "")
    : Promise.resolve("");
  // A forked master can retain stderr. Bound the drain after the foreground
  // SSH process exits so agent diagnostics cannot stall a successful connect.
  child.once("exit", () => {
    const pipe = child.stderr;
    if (pipe) setTimeout(() => pipe.destroy(), 250).unref();
  });
  const code = await new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  const diagnostic = await stderr;
  return { pid: child.pid, code, stderr: truncated ? "" : diagnostic };
}
const unsupported =
  "multiplexing_unsupported: set LOSOFT_TAUBE_HOME to a short path on a filesystem that supports Unix sockets.";
/**
 * Opens a persistent SSH master connection on the control socket that every
 * later batch-mode call reuses. Outside noninteractive key setup, OpenSSH
 * can ask for a key passphrase, a password, a second factor or a host key.
 * `persist` is an OpenSSH time or "yes" for no idle limit.
 */
export async function sshConnect(
  config: HostConfig,
  persist: string,
  consent: KeyConsent,
) {
  if (qualificationBuild() && !muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  const socket = controlSocket(config);
  if (!socket || !(await prepareControl(socket))) throw new Error(unsupported);
  const status = await withFileLock(`${markerPath(socket)}.lock`, async () => {
    if ((await inspectConnection(config)).connection === "open")
      return {
        status: "already_connected" as const,
        interactiveLogin: false,
        keyAgent: {
          status: "unknown" as const,
          hint: `The master is already open. Run taube hosts disconnect ${consent.name} and then taube hosts connect ${consent.name} --add-key.`,
        } as KeyAgent,
      };
    const agent = await prepareKeyAgent(
      config.ssh,
      consent,
      !!muxQualification(),
    );
    if (muxQualification()) {
      const argv = managedSshArgs(config.ssh);
      await stopMux(muxContext(config, socket, 3000), false);
      const diagnostic = await startWithTrace(
        socket.directory,
        agent,
        async (options) => {
          argv.splice(1, 0, ...options);
          const pid = await launchMux(
            muxContext(config, socket, 90_000),
            persist,
            argv,
          );
          return { pid, code: 0, stderr: "" };
        },
      );
      return {
        status: "connected" as const,
        interactiveLogin: false,
        keyAgent: await agent.finish(diagnostic),
      };
    }
    const previous = (await legacyBinding(socket))?.socket ?? socket;
    if (await liveIdentity(previous, config)) {
      const stopped = await controlCommand(previous, config.ssh, "stop");
      if (stopped.code !== 0)
        throw new Error("Could not stop the previous SSH master");
    }
    // A dead master can leave its pathname behind after an abrupt exit.
    await rm(previous.path, { force: true });
    const next = newLegacySocket(socket);
    const diagnostic = await startWithTrace(
      socket.directory,
      agent,
      (options) =>
        startMaster(config, persist, next.socket, {
          options,
          observe: agent.observe || !!process.stdin.isTTY,
          batch: !!consent.copyRequested && !process.stdin.isTTY,
        }),
    );
    await publishApproval(socket, next.socket, config, next.name);
    return {
      status: "connected" as const,
      keyAgent: await agent.finish(diagnostic),
      interactiveLogin: ["password", "keyboard-interactive"].includes(
        loginMethod(diagnostic) ?? "",
      ),
    };
  });
  if (!status) throw new Error("Could not lock SSH connection state");
  return status;
}
// Keep the authentication log separate from banners and stderr. A missing
// trace must not turn a working connection into a failed one.
async function startWithTrace(
  directory: string,
  agent: Awaited<ReturnType<typeof prepareKeyAgent>>,
  start: (options: string[]) => ReturnType<typeof runSsh>,
) {
  const temporary = agent.observe
    ? await mkdtemp(join(directory, "agent-")).catch(() => undefined)
    : undefined;
  const path = temporary && join(temporary, "ssh.log");
  try {
    const options = path
      ? ["-E", path, ...agentTraceOptions, ...agent.options]
      : agent.options;
    const result = await start(options).catch(async (error) => {
      if (!path) throw error;
      const log = await readEvidence(path);
      throw new Error(`${connectionErrorCode(log ?? "")}: SSH startup failed`);
    });
    const log = path ? await readEvidence(path) : undefined;
    if (result.code !== 0) {
      const detail = log || result.stderr;
      const reason = detail ? `${connectionErrorCode(detail)}: ` : "";
      throw new Error(`${reason}ssh exited ${result.code}`);
    }
    if (!agent.observe) return result.stderr;
    return log && result.pid ? authenticationLines(log, result.pid) : "";
  } finally {
    if (temporary)
      await rm(temporary, { recursive: true, force: true }).catch(
        () => undefined,
      );
  }
}

async function startMaster(
  config: HostConfig,
  persist: string,
  socket: NonNullable<ReturnType<typeof controlSocket>>,
  agent: { options: string[]; observe: boolean; batch: boolean },
) {
  return runSsh(
    [
      "-o",
      agent.batch ? "BatchMode=yes" : "BatchMode=no",
      ...agent.options,
      ...(agent.observe && !agent.options.includes("-E") ? ["-v"] : []),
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
    agent.observe,
  );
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
  if (qualificationBuild() && !muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  const socket = controlSocket(config);
  if (!socket || !(await lstat(socket.directory).catch(() => undefined)))
    return false;
  return (
    (await withFileLock(`${markerPath(socket)}.lock`, async () => {
      if (muxQualification())
        return stopMux(muxContext(config, socket, 3000), force);
      const binding = await legacyBinding(socket);
      const r = await controlCommand(
        binding?.socket ?? socket,
        config.ssh,
        force ? "exit" : "stop",
      );
      if (r.code === 0 && binding) await rm(binding.marker, { force: true });
      return r.code === 0;
    })) ?? false
  );
}
