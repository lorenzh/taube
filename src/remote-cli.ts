import { hostname } from "node:os";
import { relayCallerEnv } from "./caller.ts";
import { forwardSource, localArguments } from "./commands/local-source.ts";
import {
  admissionDeadline,
  reportAdmission,
  reportNamedSessionError,
  requestedGeneration,
} from "./commands/remote-admission.ts";
import {
  type RemoteOptions as Parsed,
  parseRemoteOptions,
} from "./commands/remote-options.ts";
import {
  format,
  remoteAttachmentRelay,
  repositoryResponse,
  validateRemoteWait,
} from "./commands/remote-relay.ts";
import type { DispatchDefaults, SessionRecord } from "./contract.ts";
import {
  type Defaults,
  effectiveDefaults,
  readConfig,
} from "./dispatch-defaults.ts";
import { DispatchError } from "./dispatch-error.ts";
import { describe } from "./host-status.ts";
import { parseAllowances, parsePermissionMode } from "./permission.ts";
import { type AdmissionRequest, muxQualification } from "./remote/admission.ts";
import { configIdentity } from "./remote/control.ts";
import { hostDiagnostic } from "./remote/host-diagnostic.ts";
import { currentSessionGeneration } from "./remote/mux-probe.ts";
import { NoEligibleHost, placementHosts } from "./remote/placement-policy.ts";
import {
  confirmSelection,
  replayRequest,
  replayUnsupportedNotice,
  type Selection,
  selectHost,
} from "./remote/replay-select.ts";
import { checkSetupHost } from "./remote/setup-profile.ts";
import { channelRefusalFix, SshProbeError } from "./remote/ssh-errors.ts";
import { remoteResults } from "./remote-results.ts";
import { parseOrigin } from "./sessions.ts";
import { errorMessage } from "./shared/errors.ts";
import { fixCommand, fixHint } from "./shared/host-fix.ts";
import { bindSshHost, prepareRelay, type SshHostConfig } from "./ssh.ts";
import { defaultsTarget } from "./targets.ts";
import { validateRepositoryUrl } from "./worktrees/repository-git.ts";

export type RemoteRequest = {
  defaults: Defaults;
  origin?: SessionRecord["origin"];
  relayResult?: boolean;
  remoteAnswers?: true;
  singleResult?: boolean;
  resolved?: DispatchDefaults;
  reservation?: string;
  verifiedTransfer?: import("./worktrees/local-transfer.ts").Transfer;
  repository?: { url: string; ref: string };
  replayBinding?: string;
  routeGeneration?: string;
};
function repository(parsed: Parsed) {
  if (parsed.values.has("repo-local")) return;
  const url = parsed.get("repo"),
    ref = parsed.get("ref");
  if (url === undefined && ref === undefined) return;
  if (!url || !ref || parsed.values.has("cwd") || parsed.values.has("worktree"))
    throw new Error(
      "Use --repo URL and --ref REF together as the dispatch worktree.",
    );
  return { url: validateRepositoryUrl(url), ref };
}
class RemotePreflightError extends Error {
  readonly errorCode: string;
  readonly fix?: typeof channelRefusalFix | null;
  constructor(
    message: string,
    errorCode: string,
    fix?: typeof channelRefusalFix | null,
  ) {
    super(message);
    this.errorCode = errorCode;
    this.fix = fix;
  }
}

async function checkHost(
  name: string,
  config: Record<string, SshHostConfig>,
  target: Awaited<ReturnType<typeof defaultsTarget>> | undefined,
) {
  if (!Object.hasOwn(config, name))
    throw new RemotePreflightError(`Unknown host ${name}.`, "unknown_host");
  const h = await describe(name, config[name]);
  if (h.errorCode) {
    const fix = h.fix;
    if (fix && "argv" in fix)
      throw new RemotePreflightError(
        `${h.errorCode}: run ${fixCommand(fix)} in a terminal`,
        h.errorCode,
      );
    throw new RemotePreflightError(hostDiagnostic(h), h.errorCode, fix);
  }
  if (!target) return;
  const adapters = h.status?.adapters ?? [];
  const adapter =
    adapters.find((a) => a.id === target.typedId) ??
    adapters.find((a) => a.id === target.id);
  if (adapter?.errorCode === "adapter_missing") {
    const hint = adapter.fix ? fixHint(adapter.fix, name) : "";
    throw new RemotePreflightError(
      `Adapter ${adapter.id} is missing on ${name}${hint}`,
      adapter.errorCode,
    );
  }
}
function placementArgs(p: Parsed, name: string) {
  const labels = p.values.get("host-label") ?? [];
  const raw = p.get("host-wait-ms");
  if (name !== "auto" && (labels.length || raw !== undefined))
    throw new Error("--host-label and --host-wait-ms require --host auto");
  const wait = Number(raw ?? 0);
  if (!Number.isSafeInteger(wait) || wait < 0)
    throw new Error("invalid --host-wait-ms");
  return { labels, wait };
}
function forwarded(command: string, p: Parsed) {
  const args = [command, ...p.forwarded];
  // A receiver that predates launcher consent must reject the new switch
  // before creating a checkout. Silence would run an unchecked project argv.
  if (
    command === "dispatch" &&
    (p.values.has("repo") || p.values.has("repo-local")) &&
    !p.values.has("allow-project-launcher")
  )
    args.splice(args[1]?.startsWith("-") ? 1 : 2, 0, "--no-project-launcher");
  if (!p.values.has("prompt-file")) return { args };
  const file = p.get("prompt-file");
  if (!file || p.values.has("prompt"))
    throw new Error("Choose --prompt or --prompt-file");
  return { args, file };
}

function remoteOptions(
  command: string,
  p: Parsed,
  name: string,
  d: DispatchDefaults,
) {
  if (!name) throw new Error("Specify --host NAME or --host auto.");
  if (
    name === "auto" &&
    (p.values.has("setup") || p.values.has("setup-profile"))
  )
    throw new Error("Setup profiles require a named host or local dispatch.");
  const placement = placementArgs(p, name);
  const repo = repository(p);
  if (command !== "dispatch" && (name === "auto" || repo))
    throw new Error("Automatic placement and --repo require dispatch.");
  if (command === "dispatch" && d.values.permissionMode === "caller")
    throw new Error(
      "Remote dispatch requires --permission-mode deny; caller cannot relay across SSH.",
    );
  return { placement, repo };
}

async function reportRemotePreflight(
  command: string,
  output: string | undefined,
  error: unknown,
) {
  const { printPreflightFailure } = await import("./session-cli.ts");
  // A replay failure carries a machine-readable code on every command.
  if (error instanceof DispatchError) return printPreflightFailure(error);
  if (command !== "dispatch" || output !== "json") return;
  if (error instanceof NoEligibleHost)
    printPreflightFailure(error, "no_eligible_host", undefined, error.hosts);
  else if (error instanceof RemotePreflightError)
    printPreflightFailure(error, error.errorCode, error.fix);
  else if (error instanceof SshProbeError)
    printPreflightFailure(
      error,
      error.errorCode,
      error.errorCode === "ssh_channel_refused" ? channelRefusalFix : null,
    );
  else printPreflightFailure(error);
}

function usesReceiverProject(p: Parsed) {
  return [
    "repo-local",
    "repo",
    "ref",
    "cwd",
    "worktree",
    "session",
    "alias",
  ].some((key) => p.values.has(key));
}

function dispatchArguments<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof DispatchError) throw error;
    throw new RemotePreflightError(errorMessage(error), "invalid_arguments");
  }
}

async function remoteConfig() {
  try {
    return await readConfig();
  } catch (error) {
    throw new RemotePreflightError(errorMessage(error), "invalid_config");
  }
}

type Preflight = {
  startedAt: number;
  output?: string;
  selection?: Selection;
};

type LocalCommand = (
  args: string[],
  req?: RemoteRequest,
  automaticGroup?: boolean,
) => Promise<number>;

async function bindHosts(
  config: Awaited<ReturnType<typeof readConfig>>,
  name: string,
  labels: string[],
) {
  if (name === "auto") return placementHosts(config, labels);
  const hosts: Record<string, SshHostConfig> = Object.create(null);
  if (config.hosts && Object.hasOwn(config.hosts, name))
    hosts[name] = await bindSshHost(config.hosts[name]);
  return { hosts, excluded: [] };
}

function prepareDirectCommand(
  command: string,
  p: Parsed,
  local: LocalCommand,
  name: string,
) {
  if (command === "dispatch" && name === "auto" && p.values.has("target"))
    return () => local([command, ...p.args], undefined, true);
  if (name === "local" && !p.values.has("repo") && !p.values.has("ref")) {
    dispatchArguments(() => placementArgs(p, name));
    return () => local([command, ...p.args]);
  }
}

async function prepareDispatch(
  command: string,
  p: Parsed,
  local: LocalCommand,
  preflight: Preflight,
) {
  const name = p.get("host") ?? "local";
  localArguments(command, p);
  const direct = prepareDirectCommand(command, p, local, name);
  if (direct) return direct;
  const configured = await remoteConfig();
  const { defaults = {} } = configured;
  const id = command === "dispatch" ? p.positionals[0] : undefined;
  const target = id ? await defaultsTarget(id) : undefined;
  const d = effectiveDefaults(
    defaults,
    target,
    dispatchArguments(() => ({
      permissionMode: parsePermissionMode(p.values.get("permission-mode")),
      allow: parseAllowances(p.values.get("allow"), p.values.has("no-allow")),
      model: p.get("model"),
      effort: p.get("effort"),
      sessionMode: p.get("session-mode") ?? p.get("mode"),
      output: p.get("output") as "text" | "json" | undefined,
    })),
  );
  preflight.output = d.values.output;
  const { placement, repo } = dispatchArguments(() =>
    remoteOptions(command, p, name, d),
  );
  const { hosts, excluded } = await bindHosts(
    configured,
    name,
    placement.labels,
  );
  const selected = await selectHost(command, p, name, {
    hosts,
    placement: { ...placement, excluded },
    repo,
    target: id,
    checkNamedHost: (host) =>
      checkHost(host, hosts, usesReceiverProject(p) ? undefined : target),
  });
  preflight.selection = selected;
  const { host, binding } = selected;
  if (binding === "classic") console.error(replayUnsupportedNotice);
  const req: RemoteRequest = {
    defaults,
    remoteAnswers: true,
    resolved: id ? d : undefined,
    repository: repo,
    ...replayRequest(selected),
  };
  if (host === "local") return () => local([command, ...p.args], req);
  if (!Object.hasOwn(hosts, host))
    throw new RemotePreflightError(`Unknown host ${host}.`, "unknown_host");
  await checkSetupHost(p.get("setup"), host, hosts[host]);
  const dest = { host, config: hosts[host] };
  return forwardSource(p, dest, selected, (verifiedTransfer) =>
    prepareNamed(
      command,
      p,
      { ...dest, req: { ...req, verifiedTransfer }, d },
      preflight.startedAt,
    ),
  );
}

type HostContext = {
  config: SshHostConfig;
  host: string;
  req: RemoteRequest;
  d: DispatchDefaults;
};

// A managed destination reaches its receiver only through the approved
// master, so an ordinary session command adopts its observed generation.
async function prepareNamed(
  command: string,
  p: Parsed,
  context: HostContext,
  startedAt: number,
) {
  const { config, host } = context;
  const generation = await currentSessionGeneration(config).catch((error) => {
    if (command === "sessions") reportNamedSessionError(host, p, error);
    throw error;
  });
  if (!generation) return prepareForward(command, p, context);
  if (command !== "sessions")
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  return prepareNamedSession(p, context, generation, startedAt);
}

async function prepareNamedSession(
  p: Parsed,
  context: HostContext,
  generation: string,
  startedAt: number,
) {
  const { config, host } = context;
  try {
    const run = await prepareForward("sessions", p, {
      ...context,
      admission: {
        host,
        destination: config.ssh,
        configIdentity: configIdentity(config),
        generation,
        deadline: admissionDeadline(p, startedAt),
      },
    });
    return () =>
      run().catch((error) => reportNamedSessionError(host, p, error));
  } catch (error) {
    reportNamedSessionError(host, p, error);
  }
}
async function prepareForward(
  command: string,
  p: Parsed,
  {
    config,
    host,
    req,
    d,
    admission,
  }: {
    config: SshHostConfig;
    host: string;
    req: RemoteRequest;
    d: DispatchDefaults;
    admission?: AdmissionRequest;
  },
) {
  const { args, file, results } = dispatchArguments(() => {
    validateRemoteWait(command, p);
    return {
      ...forwarded(command, p),
      results: remoteResults(command, p.positionals, p.values),
    };
  });
  if (command === "dispatch" && req.routeGeneration)
    args[0] = "_replay-dispatch";
  args.push(...(results?.flags ?? []));
  const attachment = await remoteAttachmentRelay(command, p);
  if (attachment) args.push(...attachment.flags);
  const env = {
    ...relayCallerEnv(process.env),
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      ...req,
      origin: parseOrigin({ hostname: hostname().split(".")[0] }),
      singleResult: command === "sessions" && p.values.has("result-file"),
      relayResult: results && command === "dispatch",
    }),
  };
  // The download streams raw payload bytes into a verified caller-local file,
  // so it cannot share the ordinary relay's formatted output.
  if (command === "sessions" && p.positionals[0] === "attachment") {
    const attachmentId = p.positionals[2];
    const out = p.get("out") ?? p.get("output");
    return async () => {
      const { downloadRemoteAttachment } = await import(
        "./remote/attachment-download.ts"
      );
      const result = await downloadRemoteAttachment(
        { config, host, args, env },
        attachmentId,
        out,
      );
      if (result.path) console.log(JSON.stringify({ path: result.path }));
      return result.code;
    };
  }
  const run = await prepareRelay(config, {
    host,
    argv: args,
    env,
    format: attachment ? "json" : (results?.format ?? format(command, p, d)),
    file: attachment?.input ?? file,
    receive: req.repository
      ? repositoryResponse(results?.receive)
      : results?.receive,
    admission,
  });
  return async () => {
    const code = await run();
    return results ? results.exitCode(code) : code;
  };
}

async function routeAdmitted(
  command: string,
  p: Parsed,
  request: Pick<AdmissionRequest, "host" | "generation" | "deadline">,
) {
  if (command === "dispatch") {
    const { sendMuxReply } = await import("./commands/mux-reply-cli.ts");
    return sendMuxReply(p.args, request);
  }
  if (!muxQualification()) reportAdmission(request.host, p, false);
  const { host } = request;
  const { hosts = {}, defaults = {} } = await remoteConfig();
  if (!Object.hasOwn(hosts, host)) reportAdmission(host, p, true);
  const config = hosts[host];
  const d = effectiveDefaults(defaults, undefined, {
    output: p.get("output") as "text" | "json" | undefined,
  });
  try {
    const run = await prepareForward(command, p, {
      config,
      host,
      req: { defaults },
      d,
      admission: {
        ...request,
        destination: config.ssh,
        configIdentity: configIdentity(config),
      },
    });
    return await run();
  } catch (error) {
    if (error instanceof SshProbeError && error.errorCode === "connection_lost")
      reportAdmission(host, p, true);
    throw error;
  }
}

export async function remoteCommand(
  command: string,
  argv: string[],
  local: LocalCommand,
) {
  const startedAt = Date.now();
  const p = parseRemoteOptions(argv);
  const name = p.get("host") ?? "local";
  if (name !== "local" && p.values.has("mcp-server"))
    throw new Error("--mcp-server requires a local dispatch.");
  const generation = await requestedGeneration(command, p, name);
  if (generation)
    return routeAdmitted(command, p, {
      host: name,
      generation,
      deadline: admissionDeadline(p, startedAt),
    });
  const preflight: Preflight = { output: p.get("output"), startedAt };
  let code = 1;
  try {
    let run: () => Promise<number>;
    try {
      run = await prepareDispatch(command, p, local, preflight);
    } catch (error) {
      await reportRemotePreflight(command, preflight.output, error);
      if (!(error instanceof DispatchError)) throw error;
      console.error(`taube: ${error.message}`);
      return code;
    }
    // The local command or SSH receiver owns receipts after the handoff.
    code = await run();
    await confirmSelection(code, preflight.selection);
    return code;
  } finally {
    const reservation = preflight.selection?.reservation;
    await reservation?.finish(code === 0 && p.values.has("detach"));
  }
}
