import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { HostConfig } from "./dispatch-defaults.ts";
import {
  type AdmissionRequest,
  usesManagedAdmission,
} from "./remote/admission.ts";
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
import { openMux } from "./remote/mux.ts";
import {
  admittedSocket,
  currentSessionGeneration,
} from "./remote/mux-probe.ts";
import { muxReceiverEntry } from "./remote/mux-receiver.ts";
import { productionProbe } from "./remote/probe-route.ts";
import {
  type Receive,
  type RelayFormat,
  relayOutput,
} from "./remote/relay-output.ts";
import { type ProbeErrorCode, SshProbeError } from "./remote/ssh-errors.ts";
import {
  bindSshHost,
  connectionErrorCode,
  type Probe,
  probeCommand,
  quote,
  type SshHostConfig,
  sshArgs,
  sshError,
  transportError,
} from "./remote/ssh-probe.ts";

export { bindSshHost, type SshHostConfig };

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
export type HostErrorCode =
  | ProbeErrorCode
  | "invalid_host_info"
  | "incompatible_protocol"
  | "max_sessions_mismatch"
  | "preflight_failed";

// The bounded POSIX probe of a host check supplies lookup evidence
// independent of the exit status and diagnostic text of the launcher.
export type ProbeEvidence = Pick<Probe, "code" | "stderr" | "timedOut"> & {
  overflow?: boolean;
  defaultLauncher?: "absent" | "present";
};

export function probeErrorCode(
  config: HostConfig,
  evidence: ProbeEvidence,
): ProbeErrorCode {
  if (evidence.timedOut) return "timeout";
  if (evidence.overflow) return "invalid_host_info";
  if (evidence.code === 255) return connectionErrorCode(evidence.stderr);
  if (config.command) return "remote_command_failed";
  if (evidence.defaultLauncher === "absent") return "taube_missing";
  return "taube_failed";
}

async function legacyProbe(
  config: SshHostConfig,
  tracking: string[] | undefined,
  deadline: number,
  admission?: AdmissionRequest,
  env: Record<string, string> = {},
) {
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

function bindLegacyProbe(config: SshHostConfig, generation?: string | null) {
  return !generation && config.master === undefined
    ? bindSshHost(config)
    : config;
}

export async function sshProbe(
  config: SshHostConfig,
  host: string,
  options: {
    tracking?: string[];
    deadline?: number;
    admission?: AdmissionRequest;
    env?: Record<string, string>;
  } = {},
) {
  const {
    tracking,
    admission,
    deadline = Date.now() + 3000,
    env = {},
  } = options;
  if (admission) return legacyProbe(config, tracking, deadline, admission, env);
  const state = await launchState(host, config);
  const selected = await currentSessionGeneration(config);
  if (!state.seen && !tracking && !selected)
    return legacyProbe(config, tracking, deadline, undefined, env);
  if (!state.plan)
    return revalidatedRequest(host, config, deadline, {
      tracking,
      generation: selected ?? undefined,
      env,
    });
  const generation = await inspectionGeneration(host, config, state.plan, {
    stored: state.generation,
    requested: selected ?? undefined,
  });
  if (tracking && generation)
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  // Automatic placement withholds a receiver without a proven read-only
  // entry. An expressly requested inspection keeps the launcher the explicit
  // check verified, so a check never makes a working listing worse.
  if (!state.readOnly && tracking)
    throw new SshProbeError(
      "Read-only inspection could not be established",
      "inspection_unsupported",
    );
  const plan = state.plan;
  const run = await checkedProbe(config, {
    host,
    plan,
    tracking,
    deadline,
    generation,
    readOnly: state.readOnly,
    env,
  });
  if (acceptedReply(run, env)) return run.stdout;
  if (!(await invalidatePlan(host, plan, deadline)))
    throw new SshProbeError("Host plan changed", "check_superseded");
  return revalidatedRequest(host, config, deadline, {
    tracking,
    generation: generation ?? undefined,
    env,
  });
}

async function checkedProbe(
  config: SshHostConfig,
  route: {
    host: string;
    plan: LaunchPlan;
    tracking?: string[];
    deadline: number;
    generation: string | null;
    readOnly: boolean;
    env: Record<string, string>;
  },
) {
  const { host, plan, tracking, deadline, generation, readOnly, env } = route;
  const command = checkedInspection(plan, await inspectionIdentity(), {
    tracking,
    readOnly,
    env,
  });
  const bound = await bindLegacyProbe(config, generation);
  const run = await productionProbe(
    { host, config: bound, deadline, generation },
    command,
  );
  if (run.timedOut) throw new SshProbeError("probe timeout", "timeout");
  if (run.overflow)
    throw new SshProbeError(
      "Probe output exceeded its limit",
      "invalid_host_info",
    );
  return run;
}

// Implicit revalidation proves the launch environment and nothing else. A
// requested operation waits for the republished plan, so the receiver never
// acts while its environment is still unproven.
async function revalidatedRequest(
  host: string,
  config: SshHostConfig,
  deadline: number,
  options: {
    tracking?: string[];
    generation?: string;
    env: Record<string, string>;
  },
) {
  const { tracking, generation, env } = options;
  const raw = await revalidatedProbe(host, config, deadline, {
    tracking,
    generation,
  });
  if (!requestsOperation(env)) return raw;
  const state = await launchState(host, config);
  // A revalidation that publishes no plan leaves the receiver's documented
  // default launcher as the only route for the operation.
  if (!state.plan)
    return legacyProbe(config, tracking, deadline, undefined, env);
  const run = await checkedProbe(config, {
    host,
    plan: state.plan,
    tracking,
    deadline,
    generation: generation ?? null,
    readOnly: state.readOnly,
    env,
  });
  if (acceptedReply(run, env)) return run.stdout;
  throw new SshProbeError("invalid_host_info", "invalid_host_info");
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

// The receiver acts on these variables, so an inspection that only proves the
// environment must never carry them.
const operationVariables = [
  "TAUBE_REPLAY_BOOTSTRAP",
  "TAUBE_REPLAY_LOOKUP",
  "TAUBE_REPLAY_RELEASE",
];
function requestsOperation(env: Record<string, string>) {
  return operationVariables.some((name) => env[name] !== undefined);
}

// A route release answers with its own reply instead of host info, so only an
// inspection is validated as one.
function acceptedReply(run: Probe, env: Record<string, string>) {
  if (run.code !== 0) return false;
  return !!env.TAUBE_REPLAY_RELEASE || validInspection(run.stdout);
}

function validInspection(raw: string) {
  try {
    return parseHostInfo(raw).protocolVersion === 1;
  } catch {
    return false;
  }
}

// A guard failure proves the receiver command never started. Its unique
// marker distinguishes that failure from exit 127 returned by the command.
function guardLauncher(command: string, executable: string, marker: string) {
  const path = quote(executable);
  const guard = `if [ -f ${path} ] && [ -x ${path} ]; then ${command}; else printf '%s\\n' ${quote(marker)} >&2; exit 127; fi`;
  return ["/bin/sh", "-c", guard].map(quote).join(" ");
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
  timeoutMs?: number;
  host: string;
  argv: string[];
  env: Record<string, string>;
  format: RelayFormat;
  file?: string | Buffer;
  receive?: Receive;
  admission?: AdmissionRequest;
};

function spawnRelay(args: string[], input?: number | Buffer, timeout?: number) {
  const frames = Buffer.isBuffer(input) ? input : undefined;
  const descriptor = Buffer.isBuffer(input) ? undefined : input;
  const child = spawn("ssh", args, {
    timeout,
    killSignal: "SIGKILL",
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

// The launcher and PATH of a checked plan replace the legacy lookup. The
// guard keeps a vanished launcher distinguishable from the receiver's exit.
async function checkedCommand(config: SshHostConfig, options: RelayOptions) {
  const { host, argv, env, admission } = options;
  const plan = await launchFor(
    host,
    config,
    admission?.deadline ?? Date.now() + 5000,
    admission,
  );
  const command = remoteCommand(
    plan ? { ...config, command: plan.command } : config,
    admission ? [muxReceiverEntry, ...argv] : argv,
    plan ? { ...env, PATH: plan.loginPath } : env,
    !!plan,
  );
  const marker = plan && `taube-launch-unavailable-${randomUUID()}`;
  return {
    plan,
    marker,
    command:
      plan && marker
        ? guardLauncher(command, plan.command[0], marker)
        : command,
  };
}

export async function prepareRelay(
  config: SshHostConfig,
  options: RelayOptions,
) {
  const { admission, file } = options;
  const launch = await checkedCommand(config, options);
  const start = admission
    ? prepareMuxRelay(config, admission, launch.command, options)
    : await prepareSshRelay(
        config,
        launch.command,
        options,
        !!launch.plan && usesManagedAdmission(config.ssh),
      );
  // A Buffer carries binary attachment frames and goes to stdin directly.
  const input = typeof file === "string" ? await open(file) : undefined;
  return async () => {
    try {
      const { connection, onSshFailure } = start(input);
      return await relayOutputAndExit(
        connection,
        { ...options, ...launch },
        onSshFailure,
      );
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
  { file, timeoutMs }: RelayOptions,
  isolated: boolean,
): Promise<StartRelay> {
  const { args, master } = await sshArgs(config, command, isolated);
  return (input) => ({
    connection: spawnRelay(
      args,
      Buffer.isBuffer(file) ? file : input?.fd,
      timeoutMs,
    ),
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
  {
    host,
    argv,
    format,
    receive,
    marker,
    plan,
  }: RelayOptions & { marker: string | null; plan: LaunchPlan | null },
  onSshFailure?: (diagnostic: string) => Promise<void>,
) {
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
    if (plan && marker && code === 127 && diagnostic.trim() === marker) {
      await invalidatePlan(host, plan, Date.now() + 1000);
      const error =
        plan.source === "configured" ? "remote_command_failed" : "taube_failed";
      throw new SshProbeError(error, error);
    }
    return code ?? 1;
  } finally {
    process.stdout.off("close", cancel);
    if (child.exitCode === null) cancel();
  }
}
