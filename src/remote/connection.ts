import { spawn } from "node:child_process";
import { lstat, rm } from "node:fs/promises";
import { text } from "node:stream/consumers";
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
import { launchMux, stopMux } from "./mux.ts";
import { SshProbeError } from "./ssh-errors.ts";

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
  if (qualificationBuild() && !muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  const socket = controlSocket(config);
  if (!socket || !(await prepareControl(socket))) throw new Error(unsupported);
  const status = await withFileLock(`${markerPath(socket)}.lock`, async () => {
    if ((await inspectConnection(config)).connection === "open")
      return "already_connected" as const;
    if (muxQualification()) {
      const argv = managedSshArgs(config.ssh);
      await stopMux(muxContext(config, socket, 3000), false);
      await launchMux(muxContext(config, socket, 90_000), persist, argv);
      return "connected" as const;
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
    await startMaster(config, persist, next.socket);
    await publishApproval(socket, next.socket, config, next.name);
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
