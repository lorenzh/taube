import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import type { HostConfig } from "./dispatch-defaults.ts";
import {
  type AdmissionRequest,
  isManagedDestination,
  managedSshArgs,
  muxQualification,
  qualificationBuild,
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
import { checkedInspection } from "./remote/environment-probe.ts";
import {
  checkEnvironment,
  inspectionGeneration,
  launchFor,
} from "./remote/host-check.ts";
import { parseHostInfo } from "./remote/host-info-reader.ts";
import { inspectionIdentity } from "./remote/inspection.ts";
import {
  invalidatePlan,
  type LaunchPlan,
  launchState,
} from "./remote/launch-state.ts";
import { launchMux, openMux, stopMux } from "./remote/mux.ts";
import {
  admittedSocket,
  currentSessionGeneration,
} from "./remote/mux-probe.ts";
import { muxReceiverEntry } from "./remote/mux-receiver.ts";
import { productionProbe } from "./remote/probe-route.ts";
import {
  connectionErrorCode,
  type Probe,
  type ProbeErrorCode,
  probeCommand,
  quote,
  SshProbeError,
  sshArgs,
} from "./remote/ssh-probe.ts";
import { withFileLock } from "./session-lease.ts";

function remoteCommand(
  config: HostConfig,
  argv: string[],
  env: Record<string, string> = {},
  replaceShell = false,
) {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${quote(v)}`);
  return [
    ...vars,
    ...(replaceShell ? ["exec"] : []),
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
async function probeErrorCode(
  config: HostConfig,
  r: Probe,
  deadline: number,
): Promise<ProbeErrorCode> {
  if (r.timedOut) return "timeout";
  if (r.overflow) return "invalid_host_info";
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

async function legacyProbe(
  config: HostConfig,
  tracking: string[] | undefined,
  deadline: number,
) {
  const command = remoteCommand(
    config,
    ["host-info", "--json"],
    tracking ? { TAUBE_TRACK_SESSIONS: JSON.stringify(tracking) } : {},
  );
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
export async function sshProbe(
  config: HostConfig,
  host: string,
  tracking?: string[],
  deadline = Date.now() + 3000,
) {
  const state = await launchState(host, config);
  const selected = await currentSessionGeneration(config);
  if (!state.seen && !tracking && !selected)
    return legacyProbe(config, tracking, deadline);
  if (!state.plan)
    return revalidatedProbe(host, config, deadline, {
      tracking,
      generation: selected ?? undefined,
    });
  const generation = await inspectionGeneration(host, config, state.plan, {
    stored: state.generation,
    requested: selected ?? undefined,
  });
  if (tracking && generation)
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  if (!state.readOnly)
    throw new SshProbeError(
      "Read-only inspection could not be established",
      "inspection_unsupported",
    );
  const command = checkedInspection(
    state.plan,
    await inspectionIdentity(),
    tracking,
  );
  const run = await productionProbe(
    { host, config, deadline, generation },
    command,
  );
  if (run.timedOut) throw new SshProbeError("probe timeout", "timeout");
  if (run.overflow)
    throw new SshProbeError(
      "Probe output exceeded its limit",
      "invalid_host_info",
    );
  if (run.code === 0 && validInspection(run.stdout)) return run.stdout;
  if (!(await invalidatePlan(host, state.plan, deadline)))
    throw new SshProbeError("Host plan changed", "check_superseded");
  return revalidatedProbe(host, config, deadline, {
    tracking,
    generation: generation ?? undefined,
  });
}

async function revalidatedProbe(
  host: string,
  config: HostConfig,
  deadline: number,
  options: { tracking?: string[]; generation?: string },
) {
  const { result } = await checkEnvironment(host, config, {
    implicit: true,
    deadline,
    batchOnly: !!options.tracking,
    ...options,
  });
  if (result.raw) return result.raw;
  const code = result.errorCode ?? "invalid_host_info";
  throw new SshProbeError(code, code);
}

function validInspection(raw: string) {
  try {
    return parseHostInfo(raw).protocolVersion === 1;
  } catch {
    return false;
  }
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

// A guard failure proves the receiver command never started. Its unique
// marker distinguishes that failure from exit 127 returned by the command.
function guardLauncher(command: string, executable: string, marker: string) {
  const path = quote(executable);
  const guard = `if [ -f ${path} ] && [ -x ${path} ]; then ${command}; else printf '%s\\n' ${quote(marker)} >&2; exit 127; fi`;
  return ["/bin/sh", "-c", guard].map(quote).join(" ");
}

async function relayExit(
  host: string,
  plan: LaunchPlan | null,
  code: number | null,
  stderr: { marker: string | null; diagnostic: string; mediated: boolean },
) {
  if (!stderr.mediated && code === 255)
    throw new Error(sshError(code, stderr.diagnostic));
  if (plan && code === 127 && stderr.diagnostic.trim() === stderr.marker) {
    await invalidatePlan(host, plan, Date.now() + 1000);
    const error =
      plan.source === "configured" ? "remote_command_failed" : "taube_failed";
    throw new SshProbeError(error, error);
  }
  return code ?? 1;
}

function usesPromptStdin(argv: string[]) {
  return (
    (argv[0] === "dispatch" ||
      (argv[0] === "sessions" &&
        ["send", "resume", "continue"].includes(argv[1]))) &&
    !argv.some((arg) => /^--prompt(?:=|$)/.test(arg))
  );
}

async function startRelay(
  config: HostConfig,
  argv: string[],
  command: string,
  options: { file?: string; admission?: AdmissionRequest; checked: boolean },
) {
  const { admission, file } = options;
  const input = file === undefined ? undefined : await open(file);
  const closeInput = () => input?.close();
  try {
    if (admission) {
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
    const managed = qualificationBuild() && isManagedDestination(config.ssh);
    const args = await sshArgs(
      config,
      command,
      false,
      !options.checked || !managed,
    );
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
  const plan = await launchFor(
    host,
    config,
    admission?.deadline ?? Date.now() + 5000,
    admission,
  );
  const launch = plan ? { ...config, command: plan.command } : config;
  const effective = plan ? { ...env, PATH: plan.loginPath } : env;
  const command = remoteCommand(
    launch,
    admission ? [muxReceiverEntry, ...argv] : argv,
    effective,
    !!plan,
  );
  const marker = plan && `taube-launch-unavailable-${randomUUID()}`;
  const guarded =
    marker && plan ? guardLauncher(command, plan.command[0], marker) : command;
  const { child, done, cancel, closeInput, mediated, interrupted } =
    await startRelay(config, argv, guarded, {
      file,
      admission,
      checked: !!plan,
    });
  const stdout = child.stdout;
  if (!stdout || !child.stderr) throw new Error("Missing SSH output pipes");
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-8192);
    if (!marker || !`${marker}\n`.startsWith(diagnostic))
      process.stderr.write(chunk);
  });
  process.stdout.once("close", cancel);

  try {
    const [code] = await Promise.all([
      done,
      relayOutput(stdout, format, host, argv, { receive, interrupted }),
    ]);
    return await relayExit(host, plan, code, { marker, diagnostic, mediated });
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
  if (qualificationBuild() && !muxQualification())
    throw new Error("admission_unsupported");
  const managed = muxQualification() ? managedSshArgs(config.ssh) : null;
  const socket = controlSocket(config);
  if (!socket || !(await prepareControl(socket))) throw new Error(unsupported);
  const status = await withFileLock(`${markerPath(socket)}.lock`, async () => {
    if ((await inspectConnection(config)).connection === "open")
      return "already_connected" as const;
    if (managed) {
      await stopMux(muxContext(config, socket, 3000), false);
      await launchMux(muxContext(config, socket, 90_000), persist, managed);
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
  if (qualificationBuild() && !muxQualification())
    throw new Error("admission_unsupported");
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
