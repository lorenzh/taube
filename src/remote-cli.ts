import { randomUUID } from "node:crypto";
import { type CallerFlags, callerEnv, resolveCaller } from "./caller.ts";
import {
  forwarded,
  type Parsed,
  placementArgs,
  remoteArgs,
  repository,
  usesReceiverProject,
} from "./commands/remote-options.ts";
import { receiverHomeError } from "./config/receiver-home.ts";
import type { DispatchDefaults } from "./contract.ts";
import { classifyReplay } from "./dispatch/request-receipt.ts";
import {
  type Defaults,
  effectiveDefaults,
  readConfig,
} from "./dispatch-defaults.ts";
import { DispatchError } from "./dispatch-error.ts";
import {
  checkHostStatus,
  describe,
  RemotePreflightError,
} from "./host-status.ts";
import { parseAllowances, parsePermissionMode } from "./permission.ts";
import { place } from "./placement.ts";
import {
  confirmReplayRoute,
  negotiateReplay,
  type RouteScope,
  readReplayRoute,
  releasePrunedRoute,
  retryAutoRoute,
  saveReplayRoute,
  withReplayRoute,
} from "./remote/replay-route.ts";
import { remoteResults } from "./remote-results.ts";
import { errorMessage } from "./shared/errors.ts";
import { bindSshHost, prepareRelay, type SshHostConfig } from "./ssh.ts";
import { defaultsTarget } from "./targets.ts";

export type RemoteRequest = {
  defaults: Defaults;
  relayResult?: boolean;
  singleResult?: boolean;
  resolved?: DispatchDefaults;
  reservation?: string;
  repository?: { url: string; ref: string };
  replayBinding?: string;
  routeGeneration?: string;
};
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
async function checkHost(
  name: string,
  config: Record<string, SshHostConfig>,
  target: Awaited<ReturnType<typeof defaultsTarget>> | undefined,
) {
  if (!Object.hasOwn(config, name))
    throw new RemotePreflightError(`Unknown host ${name}.`, "unknown_host");
  const h = await describe(name, config[name]);
  checkHostStatus(h, target);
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
    error instanceof RemotePreflightError ? error.fix : undefined,
  );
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

async function destination(command: string, p: Parsed, name: string) {
  let output = p.get("output");
  try {
    const { hosts: configured = {}, defaults = {} } = await remoteConfig();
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
    const hosts = Object.fromEntries(
      await Promise.all(
        Object.entries(configured).map(
          async ([label, config]) =>
            [label, await bindSshHost(config)] as const,
        ),
      ),
    );
    return { repo, hosts, defaults, d, placement, target: id, adapter: target };
  } catch (error) {
    await reportRemotePreflight(command, output, error);
    throw error;
  }
}

function requestScope(p: Parsed, requestId: string): Promise<RouteScope> {
  const flags = callerFlags(p);
  const caller = resolveCaller(process.env, flags);
  return import("./session-cli.ts").then(({ currentDispatcher }) => {
    const dispatcher =
      currentDispatcher(p.get("dispatcher"), caller) ??
      `${caller.host}:${caller.conversationId}`;
    return { caller, dispatcher, requestId };
  });
}

function callerFlags(p: Parsed): CallerFlags {
  return {
    "caller-harness": p.values.get("caller-harness"),
    "caller-session-id": p.values.get("caller-session-id"),
  };
}

type Destination = Awaited<ReturnType<typeof destination>>;
type Reservation = Awaited<ReturnType<typeof place>>;
type Selection = {
  host: string;
  binding?: string;
  reservation?: Reservation;
  attemptId?: string;
  routeGeneration?: string;
  routeScope?: RouteScope;
};

async function newReplayRoute(input: {
  name: string;
  d: Destination;
  scope: RouteScope;
  inputs: string;
  negotiate: (host: string) => ReturnType<typeof negotiateReplay>;
}): Promise<Selection> {
  const { name, d, scope, inputs, negotiate } = input;
  const reservation =
    name === "auto"
      ? await place({
          hosts: d.hosts,
          target: d.target ?? "",
          ...d.placement,
          replay: true,
        })
      : undefined;
  try {
    const host = reservation?.host ?? name;
    const { binding, fenced } = await negotiate(host);
    const generation = fenced ? randomUUID() : undefined;
    await saveReplayRoute(scope, {
      host,
      binding,
      requestedHost: name,
      generation,
      inputs,
      attempt: reservation && { id: reservation.id, pid: process.pid },
    });
    return { host, binding, reservation, routeGeneration: generation };
  } catch (error) {
    await reservation?.finish(false);
    throw error;
  }
}

function matchesRoute(
  prior: { requestedHost: string; host: string; inputs: string },
  name: string,
  inputs: string,
) {
  return (
    (name === prior.requestedHost || name === prior.host) &&
    prior.inputs === inputs
  );
}

async function selectReplayHost(
  p: Parsed,
  name: string,
  d: Destination,
  requestId: string,
): Promise<Selection> {
  const scope = await requestScope(p, requestId);
  const negotiate = (host: string, expected?: string) => {
    if (host !== "local" && !Object.hasOwn(d.hosts, host)) {
      if (expected) throw receiverHomeError();
      throw new RemotePreflightError(`Unknown host ${host}.`, "unknown_host");
    }
    return negotiateReplay({
      host,
      config: d.hosts[host],
      expected,
      target:
        expected ||
        name === "auto" ||
        host === "local" ||
        usesReceiverProject(p)
          ? undefined
          : d.adapter,
      required: !!d.repo || name === "auto",
      env: {
        ...callerEnv(),
        TAUBE_REPLAY_BOOTSTRAP: JSON.stringify({
          flags: callerFlags(p),
          dispatcher: scope.dispatcher,
        }),
      },
    });
  };
  const inputs = JSON.stringify({
    target: d.target,
    labels: [...d.placement.labels].sort(),
    repo: d.repo,
  });
  const result = await withReplayRoute(scope, async () => {
    const prior = await readReplayRoute(scope);
    const fresh = () => newReplayRoute({ name, d, scope, inputs, negotiate });
    if (!prior) return fresh();
    const env = {
      ...callerEnv(),
      TAUBE_REPLAY_LOOKUP: JSON.stringify({
        ...scope,
        flags: callerFlags(p),
        binding: prior.binding,
        generation: prior.generation,
      }),
    };
    const { binding, fenced } = await negotiate(prior.host, prior.binding);
    if (prior.generation && !fenced) throw receiverHomeError();
    if (!matchesRoute(prior, name, inputs)) {
      await releasePrunedRoute(
        prior,
        scope,
        d.hosts[prior.host],
        callerFlags(p),
      );
      return fresh();
    }
    if (prior.requestedHost === "auto")
      return {
        ...(await retryAutoRoute({
          prior,
          scope,
          hosts: d.hosts,
          target: d.target ?? "",
          wait: d.placement.wait,
          env,
        })),
        routeGeneration: prior.generation,
      };
    return { host: prior.host, binding, routeGeneration: prior.generation };
  });
  if (!result) throw new Error("Could not lock the request route.");
  return { ...result, routeScope: scope };
}

async function collectionHost(
  p: Parsed,
  name: string,
  d: Destination,
): Promise<Selection> {
  const routes = await Promise.all(
    (p.values.get("request-id") ?? []).map(async (id) => {
      const scope = await requestScope(p, id).catch(() => undefined);
      return scope && readReplayRoute(scope, true);
    }),
  );
  const bound = routes.filter((route) => route && route.binding !== "classic");
  if (!bound.length) return { host: name };
  const binding = bound[0]?.binding;
  if (bound.some((route) => route?.host !== name || route.binding !== binding))
    throw receiverHomeError();
  await negotiateReplay({
    host: name,
    config: d.hosts[name],
    required: true,
    env: {},
    expected: binding,
  });
  return { host: name, binding };
}

async function selectHost(
  command: string,
  p: Parsed,
  name: string,
  d: Destination,
): Promise<Selection> {
  if (command === "sessions") return collectionHost(p, name, d);
  const id = p.get("request-id");
  if (
    command === "dispatch" &&
    id &&
    classifyReplay({
      detached: p.values.has("detach"),
      requestId: id,
      alias: p.values.has("alias"),
      group: p.values.has("target"),
    })
  )
    return selectReplayHost(p, name, d, id);
  if (name === "auto") {
    const reservation = await place({
      hosts: d.hosts,
      target: d.target ?? "",
      ...d.placement,
    });
    return { host: reservation.host, reservation };
  }
  if (name !== "local" && command === "dispatch")
    await checkHost(
      name,
      d.hosts,
      usesReceiverProject(p) ? undefined : d.adapter,
    );
  return { host: name };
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
  hosts: Record<string, SshHostConfig>,
  host: string,
  req: RemoteRequest,
  d: DispatchDefaults,
) {
  if (!Object.hasOwn(hosts, host)) throw new Error(`Unknown host ${host}.`);
  const { args, file, results } = await prepareForward(command, p, d);
  if (command === "dispatch" && req.routeGeneration)
    args[0] = "_replay-dispatch";
  if (results) args.push(...results.flags);
  const env = {
    ...callerEnv(),
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      ...req,
      singleResult: command === "sessions" && p.values.has("result-file"),
      relayResult: results && command === "dispatch",
    }),
  };
  const execute = await prepareRelay(hosts[host], {
    host,
    argv: args,
    env,
    format: results?.format ?? format(command, p, d),
    file,
    receive: results?.receive,
  });
  const code = await execute();
  return results ? results.exitCode(code) : code;
}
async function confirmSelection(code: number, selected: Selection) {
  const { routeScope, binding } = selected;
  if (code === 0 && routeScope && binding && binding !== "classic")
    await confirmReplayRoute(routeScope, binding, selected.routeGeneration);
}

async function checkLocalPlacement(command: string, p: Parsed, name: string) {
  try {
    dispatchArguments(() => placementArgs(p, name));
  } catch (error) {
    await reportRemotePreflight(command, p.get("output"), error);
    throw error;
  }
}
type LocalCommand = (
  args: string[],
  req?: RemoteRequest,
  automaticGroup?: boolean,
) => Promise<number>;

export async function remoteCommand(
  command: string,
  argv: string[],
  local: LocalCommand,
) {
  const p = remoteArgs(argv),
    name = p.get("host") ?? "local";
  if (command === "dispatch" && name === "auto" && p.values.has("target")) {
    if (p.values.has("repo") || p.values.has("ref")) {
      try {
        dispatchArguments(() => repository(p));
      } catch (error) {
        await reportRemotePreflight(command, p.get("output"), error);
        throw error;
      }
    }
    return local([command, ...p.args], undefined, true);
  }
  if (name === "local" && !p.values.has("repo") && !p.values.has("ref")) {
    await checkLocalPlacement(command, p, name);
    return local([command, ...p.args]);
  }
  const dest = await destination(command, p, name);
  let selected: Selection;
  try {
    selected = await selectHost(command, p, name, dest);
  } catch (error) {
    if (!(error instanceof DispatchError)) {
      await reportRemotePreflight(command, dest.d.values.output, error);
      throw error;
    }
    (await import("./session-cli.ts")).printPreflightFailure(error);
    console.error(`taube: ${error.message}`);
    return 1;
  }
  return dispatchToSelection(command, p, dest, selected, local);
}

async function dispatchToSelection(
  command: string,
  p: Parsed,
  dest: Destination,
  selected: Selection,
  local: LocalCommand,
) {
  const { repo, hosts, defaults, d } = dest;
  const { host, binding, reservation, attemptId } = selected;
  if (binding === "classic")
    console.error(
      "taube: receipt replay unsupported; collect with sessions wait --request-id.",
    );
  let code = 1;
  try {
    const req = {
      defaults,
      resolved: command === "dispatch" && p.positionals.length ? d : undefined,
      repository: repo,
      reservation: reservation?.id ?? attemptId,
      replayBinding: binding,
      routeGeneration: selected.routeGeneration,
    };
    if (host === "local") code = await local([command, ...p.args], req);
    else {
      code = await forwardRemote(command, p, hosts, host, req, d);
    }
    await confirmSelection(code, selected);
    return code;
  } finally {
    await reservation?.finish(code === 0 && p.values.has("detach"));
  }
}
