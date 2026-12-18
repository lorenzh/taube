// Opens and revokes explicit SSH masters for the legacy and qualified profiles.
import { spawn } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HostConfig } from "../dispatch-defaults.ts";
import { withFileLock } from "../session-lease.ts";
import { errorMessage } from "../shared/errors.ts";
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
  diagnosticLines,
  finishKeyAgent,
  planKeyAgent,
  readEvidence,
} from "./key-agent.ts";
import { launchMux, stopMux } from "./mux.ts";
import { SshProbeError } from "./ssh-errors.ts";

async function runMaster(args: string[]) {
  const child = spawn("ssh", args, { stdio: "inherit" });
  const code = await new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  if (code !== 0) throw new Error(`ssh exited ${code}`);
  return child.pid;
}
const unsupported =
  "multiplexing_unsupported: set LOSOFT_TAUBE_HOME to a short path on a filesystem that supports Unix sockets.";
/**
 * Opens a persistent SSH master connection on the control socket that every
 * later batch-mode call reuses. OpenSSH runs without BatchMode here, so it
 * can ask for a key passphrase, a password, a second factor or a host key.
 * `persist` is an OpenSSH time or "yes" for no idle limit.
 */
export async function sshConnect(
  config: HostConfig,
  persist: string,
  consent: { addKey?: boolean; offer?: () => Promise<boolean> } = {},
) {
  if (qualificationBuild() && !muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  const managed = muxQualification() ? managedSshArgs(config.ssh) : null;
  const socket = controlSocket(config);
  if (!socket || !(await prepareControl(socket))) throw new Error(unsupported);
  const next = newLegacySocket(socket);
  const argv = managed ?? [
    "ssh",
    ...masterArgs(config, persist, next.socket.option),
  ];
  const plan = await planKeyAgent(
    { argv, managed: managed !== null },
    consent.addKey ?? false,
    consent.offer,
  );
  const result = await withFileLock(`${markerPath(socket)}.lock`, async () => {
    if ((await inspectConnection(config)).connection === "open")
      return {
        status: "already_connected" as const,
        keyAgent: plan.result,
        diagnostic: [] as string[],
      };
    const options = plan.add ? ["-o", "AddKeysToAgent=yes"] : [];
    const start = managed
      ? (options: string[]) =>
          startQualifiedMaster(config, socket, persist, [argv[0], ...options])
      : (options: string[]) => startLegacyMaster(config, socket, next, options);
    const { trace, diagnostic } = await startMaster(
      [...options, ...argv.slice(1)],
      socket.directory,
      plan.observe,
      start,
    );
    return {
      status: "connected" as const,
      keyAgent: await finishKeyAgent(plan, trace),
      diagnostic,
    };
  });
  if (!result) throw new Error("Could not lock SSH connection state");
  return result;
}

async function startLegacyMaster(
  config: HostConfig,
  socket: NonNullable<ReturnType<typeof controlSocket>>,
  next: ReturnType<typeof newLegacySocket>,
  args: string[],
) {
  const previous = (await legacyBinding(socket))?.socket ?? socket;
  if (await liveIdentity(previous, config)) {
    const stopped = await controlCommand(previous, config.ssh, "stop");
    if (stopped.code !== 0)
      throw new Error("Could not stop the previous SSH master");
  }
  // A dead master can leave its pathname behind after an abrupt exit.
  await rm(previous.path, { force: true });
  const pid = await runMaster(args);
  await publishApproval(socket, next.socket, config, next.name);
  return pid;
}

async function startQualifiedMaster(
  config: HostConfig,
  socket: NonNullable<ReturnType<typeof controlSocket>>,
  persist: string,
  args: string[],
) {
  await stopMux(muxContext(config, socket, 3000), false);
  return launchMux(muxContext(config, socket, 90_000), persist, args);
}

function masterArgs(config: HostConfig, persist: string, control: string) {
  return [
    "-o",
    "BatchMode=no",
    "-o",
    "ControlMaster=yes",
    "-o",
    control,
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
  ];
}

async function startMaster(
  args: string[],
  directory: string,
  observe: Awaited<ReturnType<typeof planKeyAgent>>["observe"],
  start: (argv: string[]) => Promise<number | undefined>,
) {
  // Keep SSH's log separate from server banners and diagnostics. Limit
  // extra logging to authentication routines in the persistent process.
  const log =
    observe?.direct && observe.trace
      ? await mkdtemp(join(directory, "agent-")).catch(() => undefined)
      : undefined;
  if (!log) {
    await start(args);
    return { diagnostic: [] as string[] };
  }
  const path = join(log, "ssh.log");
  try {
    const pid = await start(["-E", path, ...agentTraceOptions, ...args]);
    const evidence = await readEvidence(path);
    return {
      trace:
        pid !== undefined && evidence !== undefined
          ? { pid, log: evidence }
          : undefined,
      diagnostic: diagnosticLines(evidence),
    };
  } catch (error) {
    // `-E` captured OpenSSH's own output as well. Carry it with the failure,
    // which would otherwise lose it with the temporary log.
    const diagnostic = diagnosticLines(await readEvidence(path));
    if (!diagnostic.length) throw error;
    throw new Error([...diagnostic, errorMessage(error)].join("\n"));
  } finally {
    await rm(log, { recursive: true, force: true }).catch(() => undefined);
  }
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
