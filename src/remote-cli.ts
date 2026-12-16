import { parseArgs } from "node:util";
import { relayCallerEnv } from "./caller.ts";
import { fixCommand, fixHint, hostDiagnostic } from "./commands/hosts-cli.ts";
import type { DispatchDefaults } from "./contract.ts";
import {
  type Defaults,
  effectiveDefaults,
  type HostConfig,
  readConfig,
} from "./dispatch-defaults.ts";
import { describe } from "./host-status.ts";
import { parseAllowances, parsePermissionMode } from "./permission.ts";
import { place } from "./placement.ts";
import {
  type AdmissionRequest,
  admissionFailure,
  generationPattern,
  muxQualification,
} from "./remote/admission.ts";
import { configIdentity } from "./remote/control.ts";
import { launchState } from "./remote/launch-state.ts";
import { currentSessionGeneration } from "./remote/mux-probe.ts";
import { remoteResults } from "./remote-results.ts";
import { errorMessage } from "./shared/errors.ts";
import { relay } from "./ssh.ts";
import { defaultsTarget } from "./targets.ts";
import { rewriteWorktreeArgs } from "./worktree-args.ts";

export type RemoteRequest = {
  defaults: Defaults;
  relayResult?: boolean;
  singleResult?: boolean;
  resolved?: DispatchDefaults;
  reservation?: string;
  repository?: { url: string; ref: string };
};
const remoteFlags = ["host", "repo", "ref", "host-label", "host-wait-ms"];
function options(argv: string[]) {
  const strings = [
    ...remoteFlags,
    "master-generation",
    "output",
    "prompt",
    "prompt-file",
    "request-id",
    "session",
    "alias",
    "target",
    "cwd",
    "dispatcher",
    "model",
    "effort",
    "mode",
    "allow",
    "permission-mode",
    "caller-harness",
    "caller-session-id",
    "worktree",
    "worktree-base",
    "queue-timeout-ms",
    "result-file",
    "result-dir",
    "group",
    "id",
    "status",
    "timeout-ms",
    "exact-turn",
    "interrupt-timeout-ms",
    "older-than",
    "remove-worktree",
  ];
  const { tokens, positionals } = parseArgs({
    args: rewriteWorktreeArgs(argv),
    allowPositionals: true,
    strict: false,
    tokens: true,
    options: {
      ...Object.fromEntries(
        strings.map((n) => [n, { type: "string", multiple: true }]),
      ),
      "connected-only": { type: "boolean", multiple: true },
    },
  });
  if (
    tokens.some(
      (token) =>
        token.kind === "option" &&
        token.name === "connected-only" &&
        token.inlineValue,
    )
  )
    throw new Error("--connected-only takes no value");
  const values = new Map<string, string[]>(),
    remove = new Set<number>();
  const localOnly = new Set<number>();
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    values.set(t.name, [...(values.get(t.name) ?? []), t.value ?? ""]);
    const transportOption =
      remoteFlags.includes(t.name) ||
      t.name === "connected-only" ||
      t.name === "master-generation";
    const callerFile = ["result-file", "result-dir", "prompt-file"].includes(
      t.name,
    );
    if (!transportOption && !callerFile) continue;
    const indexes = transportOption ? remove : localOnly;
    indexes.add(t.index);
    if (!t.inlineValue && t.name !== "connected-only") indexes.add(t.index + 1);
  }
  const stripped = argv.filter((_, i) => !remove.has(i));
  const forwarded = argv.filter((_, i) => !remove.has(i) && !localOnly.has(i));
  const get = (k: string) => values.get(k)?.at(-1);
  return {
    get,
    values,
    args: stripped,
    forwarded,
    positionals,
  };
}
type Parsed = ReturnType<typeof options>;
function repository(parsed: Parsed) {
  const url = parsed.get("repo"),
    ref = parsed.get("ref");
  if (url === undefined && ref === undefined) return;
  if (!url || !ref || parsed.values.has("cwd") || parsed.values.has("worktree"))
    throw new Error(
      "Use --repo URL and --ref REF together as the dispatch worktree.",
    );
  return { url, ref };
}
function format(cmd: string, p: Parsed, d: DispatchDefaults) {
  if (cmd === "surfaces") return "raw";
  if (cmd === "dispatch")
    return p.values.has("detach") || d.values.output === "json"
      ? "json"
      : "raw";
  if (p.get("output") === "text") return "raw";
  if (
    ["resume", "continue"].includes(p.positionals[0]) &&
    d.values.output !== "json"
  )
    return "raw";
  return ["watch", "turns", "permissions"].includes(p.positionals[0])
    ? "lines"
    : "json";
}
class RemotePreflightError extends Error {
  readonly errorCode: string;
  constructor(message: string, errorCode: string) {
    super(message);
    this.errorCode = errorCode;
  }
}

async function checkHost(
  name: string,
  config: NonNullable<Awaited<ReturnType<typeof readConfig>>["hosts"]>,
  target: Awaited<ReturnType<typeof defaultsTarget>> | undefined,
) {
  if (!Object.hasOwn(config, name))
    throw new RemotePreflightError(`Unknown host ${name}.`, "unknown_host");
  const state = await launchState(name, config[name]);
  // Explicit dispatch can use a checked legacy receiver without implicitly
  // invoking an inspection entry whose behavior is unknown.
  if (state.plan && !state.readOnly) return;
  const h = await describe(name, config[name]);
  if (h.errorCode) {
    const message =
      h.fix?.runOn === "local"
        ? `${h.errorCode}: run ${fixCommand(h.fix)} in a terminal`
        : hostDiagnostic(h) + (h.fix ? fixHint(h.fix, name) : "");
    throw new RemotePreflightError(message, h.errorCode);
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
  if (command !== "dispatch" || output !== "json") return;
  const { printPreflightFailure } = await import("./session-cli.ts");
  printPreflightFailure(
    error,
    error instanceof RemotePreflightError ? error.errorCode : undefined,
  );
}

function usesReceiverProject(p: Parsed) {
  return ["repo", "cwd", "worktree", "session", "alias"].some((key) =>
    p.values.has(key),
  );
}

function dispatchArguments<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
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

async function destination(command: string, p: Parsed, name: string) {
  let output = p.get("output");
  try {
    const { hosts = {}, defaults = {} } = await remoteConfig();
    const id = command === "dispatch" ? p.positionals[0] : undefined;
    const target = id ? await defaultsTarget(id) : undefined;
    const d = effectiveDefaults(defaults, target, {
      permissionMode: dispatchArguments(() =>
        parsePermissionMode(p.values.get("permission-mode")),
      ),
      allow: dispatchArguments(() =>
        parseAllowances(p.values.get("allow"), p.values.has("no-allow")),
      ),
      model: p.get("model"),
      effort: p.get("effort"),
      mode: p.get("mode"),
      output: p.get("output") as "text" | "json" | undefined,
    });
    output = d.values.output;
    const { placement, repo } = dispatchArguments(() =>
      remoteOptions(command, p, name, d),
    );
    if (name !== "auto" && name !== "local" && command === "dispatch") {
      // Host inventory describes its probe cwd. A project may supply its own
      // adapter after the receiver opens the requested directory or session.
      await checkHost(name, hosts, usesReceiverProject(p) ? undefined : target);
    }
    const reservation =
      name === "auto"
        ? await place({ hosts, target: id ?? "", ...placement })
        : undefined;
    const host = reservation?.host ?? name;
    return { repo, hosts, defaults, reservation, host, d };
  } catch (error) {
    await reportRemotePreflight(command, output, error);
    throw error;
  }
}
async function prepareForward(command: string, p: Parsed, d: DispatchDefaults) {
  try {
    return dispatchArguments(() => ({
      ...forwarded(command, p),
      results: remoteResults(command, p.positionals, p.values),
    }));
  } catch (error) {
    await reportRemotePreflight(command, d.values.output, error);
    throw error;
  }
}

async function forwardRemote(
  command: string,
  p: Parsed,
  hosts: Record<string, HostConfig>,
  host: string,
  req: RemoteRequest,
  d: DispatchDefaults,
  admission?: AdmissionRequest,
) {
  if (!Object.hasOwn(hosts, host)) throw new Error(`Unknown host ${host}.`);
  const { args, file, results } = await prepareForward(command, p, d);
  if (results) args.push(...results.flags);
  const env = {
    ...relayCallerEnv(process.env),
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      ...req,
      singleResult: command === "sessions" && p.values.has("result-file"),
      relayResult: results && command === "dispatch",
    }),
  };
  const code = await relay(
    hosts[host],
    host,
    args,
    env,
    results?.format ?? format(command, p, d),
    file,
    results?.receive,
    admission,
  );
  return results ? results.exitCode(code) : code;
}
async function requestedGeneration(command: string, p: Parsed, name: string) {
  if (!p.values.has("connected-only") && !p.values.has("master-generation"))
    return;
  if (!["sessions", "dispatch"].includes(command))
    throw new Error(
      "Generation-bound options require sessions or dispatch --session",
    );
  const generation = p.get("master-generation") ?? "";
  if (
    p.values.get("connected-only")?.length !== 1 ||
    p.values.get("master-generation")?.length !== 1 ||
    !generationPattern.test(generation)
  )
    throw new Error("Use --connected-only with one valid --master-generation");
  if (
    !name ||
    name === "local" ||
    name === "auto" ||
    p.values.get("host")?.length !== 1 ||
    ["repo", "ref", "host-label", "host-wait-ms"].some((flag) =>
      p.values.has(flag),
    )
  )
    throw new Error(
      "Generation-bound sessions require one explicit remote --host NAME",
    );
  if (command === "dispatch") return generation;
  const { isSessionOperation } = await import("./session-cli.ts");
  if (!isSessionOperation(p.positionals[0]))
    throw new Error("Unsupported generation-bound sessions subcommand");
  return generation;
}

function reportAdmission(host: string, p: Parsed, supported: boolean): never {
  const failure = admissionFailure(host, supported);
  if (p.get("output") === "json") console.log(JSON.stringify(failure));
  throw new Error(failure.errorCode);
}

function admissionDeadline(p: Parsed, startedAt: number) {
  const wait = p.positionals[0] === "wait" ? p.get("timeout-ms") : undefined;
  const budget = wait === undefined ? 300_000 : Number(wait);
  if (!Number.isSafeInteger(budget) || budget <= 0 || budget > 2_147_483_647)
    throw new Error("Invalid admission timeout");
  return startedAt + budget;
}

async function forwardAdmitted(
  p: Parsed,
  request: Pick<AdmissionRequest, "host" | "generation" | "deadline">,
  context: {
    hosts: Record<string, HostConfig>;
    req: RemoteRequest;
    d: DispatchDefaults;
  },
) {
  const { host } = request;
  const { hosts, req, d } = context;
  if (!Object.hasOwn(hosts, host)) reportAdmission(host, p, true);
  const config = hosts[host];
  const admission = {
    ...request,
    destination: config.ssh,
    configIdentity: configIdentity(config),
  };
  try {
    return await forwardRemote("sessions", p, hosts, host, req, d, admission);
  } catch (error) {
    if (error instanceof Error && error.message === "connection_lost")
      reportAdmission(host, p, true);
    throw error;
  }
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
  const { hosts, defaults, d } = await destination(command, p, request.host);
  return forwardAdmitted(p, request, { hosts, req: { defaults }, d });
}

async function forwardNamed(
  command: string,
  p: Parsed,
  request: { host: string; startedAt: number },
  context: {
    hosts: Record<string, HostConfig>;
    req: RemoteRequest;
    d: DispatchDefaults;
  },
) {
  const { host, startedAt } = request;
  const { hosts, req, d } = context;
  if (Object.hasOwn(hosts, host)) {
    const generation = await currentSessionGeneration(hosts[host]).catch(
      (error) => {
        if (error instanceof Error && error.message === "admission_unsupported")
          reportAdmission(host, p, false);
        if (error instanceof Error && error.message === "connection_lost")
          reportAdmission(host, p, true);
        throw error;
      },
    );
    if (generation && command !== "sessions") reportAdmission(host, p, false);
    if (generation)
      return forwardAdmitted(
        p,
        { host, generation, deadline: admissionDeadline(p, startedAt) },
        context,
      );
  }
  return forwardRemote(command, p, hosts, host, req, d);
}

export async function remoteCommand(
  command: string,
  argv: string[],
  local: (args: string[], req?: RemoteRequest) => Promise<number>,
) {
  const startedAt = Date.now();
  const p = options(argv),
    name = p.get("host") ?? "local";
  const generation = await requestedGeneration(command, p, name);
  if (generation)
    return routeAdmitted(command, p, {
      host: name,
      generation,
      deadline: admissionDeadline(p, startedAt),
    });
  if (name === "local" && !p.get("repo") && !p.get("ref")) {
    try {
      dispatchArguments(() => placementArgs(p, name));
    } catch (error) {
      await reportRemotePreflight(command, p.get("output"), error);
      throw error;
    }
    return local([command, ...p.args]);
  }
  const { repo, hosts, defaults, reservation, host, d } = await destination(
    command,
    p,
    name,
  );
  let code = 1;
  try {
    const req = {
      defaults,
      resolved: command === "dispatch" && p.positionals.length ? d : undefined,
      repository: repo,
      reservation: reservation?.id,
    };
    code =
      host === "local"
        ? await local([command, ...p.args], req)
        : await forwardNamed(
            command,
            p,
            { host, startedAt },
            { hosts, req, d },
          );
    return code;
  } finally {
    await reservation?.finish(code === 0 && p.values.has("detach"));
  }
}
