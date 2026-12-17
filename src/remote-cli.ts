import { randomUUID } from "node:crypto";
import { type CallerFlags, callerEnv, resolveCaller } from "./caller.ts";
import { type Parsed, remoteArgs } from "./commands/remote-options.ts";
import { receiverHomeError } from "./config/receiver-home.ts";
import type { DispatchDefaults } from "./contract.ts";
import { classifyReplay } from "./dispatch/request-receipt.ts";
import {
  type Defaults,
  effectiveDefaults,
  type HostConfig,
  readConfig,
} from "./dispatch-defaults.ts";
import { DispatchError } from "./dispatch-error.ts";
import { describe, hostHint } from "./host-status.ts";
import { parseAllowances, parsePermissionMode } from "./permission.ts";
import { mismatch, place } from "./placement.ts";
import {
  confirmReplayRoute,
  negotiateReplay,
  type ReplayRoute,
  type RouteScope,
  readReplayRoute,
  releasePrunedRoute,
  removeReplayRoute,
  retryAutoRoute,
  saveReplayRoute,
  withReplayRoute,
} from "./remote/replay-route.ts";
import { remoteResults } from "./remote-results.ts";
import { currentOwner } from "./sessions.ts";
import { bindSshHost, relay, type SshHostConfig } from "./ssh.ts";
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
async function checkHost(
  name: string,
  output: "text" | "json",
  config: Record<string, SshHostConfig>,
) {
  if (!Object.hasOwn(config, name)) throw new Error(`Unknown host ${name}.`);
  const h = await describe(name, config[name]);
  if (!h.reachable) {
    const hint = h.error ? hostHint[h.error] : undefined;
    const error = new Error(hint?.(h) ?? h.error ?? "unreachable");
    if (output === "json") {
      const { printPreflightFailure } = await import("./session-cli.ts");
      printPreflightFailure(
        error,
        h.errorCode ??
          (h.error === "auth_required" || h.error === "host_key_unknown"
            ? h.error
            : "unreachable"),
        h.fix,
      );
    }
    throw error;
  }
  if (!h.compatible) throw new Error("incompatible host protocol");
  if (mismatch(h, config[name]))
    throw new Error(`maxSessions mismatch for ${name}`);
  return h;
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
async function destination(command: string, p: Parsed, name: string) {
  const placement = placementArgs(p, name);
  const repo = repository(p);
  if (command !== "dispatch" && (name === "auto" || repo))
    throw new Error("Automatic placement and --repo require dispatch.");

  const { hosts: configured = {}, defaults = {} } = await readConfig();
  const hosts = Object.fromEntries(
    await Promise.all(
      Object.entries(configured)
        .filter(
          ([host, config]) =>
            host === name ||
            (name === "auto" &&
              placement.labels.every((label) =>
                config.labels?.includes(label),
              )),
        )
        .map(
          async ([host, config]) => [host, await bindSshHost(config)] as const,
        ),
    ),
  );
  const target = command === "dispatch" ? p.positionals[0] : undefined;
  const d = effectiveDefaults(
    defaults,
    target ? await defaultsTarget(target) : undefined,
    {
      permissionMode: parsePermissionMode(p.values.get("permission-mode")),
      allow: parseAllowances(p.values.get("allow"), p.values.has("no-allow")),
      model: p.get("model"),
      effort: p.get("effort"),
      mode: p.get("mode"),
      output: p.get("output") as "text" | "json" | undefined,
    },
  );
  if (command === "dispatch" && d.values.permissionMode === "caller")
    throw new Error(
      "Remote dispatch requires --permission-mode deny; caller cannot relay across SSH.",
    );
  return { repo, hosts, defaults, d, placement, target };
}

function requestScope(p: Parsed, requestId: string): Promise<RouteScope> {
  const flags = callerFlags(p);
  const caller = resolveCaller(process.env, flags);
  return import("./session-cli.ts").then(({ replayDispatcher }) => ({
    caller,
    dispatcher: replayDispatcher(p.get("dispatcher"), caller),
    requestId,
  }));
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
  prior?: ReplayRoute;
  negotiate: (host: string) => ReturnType<typeof negotiateReplay>;
}): Promise<Selection> {
  const { name, d, scope, inputs, prior, negotiate } = input;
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
    // A classic receiver owns the whole request ID. Persisting a route for it
    // would fence a name the receiver may already have released.
    if (binding === "classic") {
      if (prior) await removeReplayRoute(scope);
      return { host, binding, reservation };
    }
    const generation = fenced ? randomUUID() : undefined;
    await saveReplayRoute(scope, {
      host,
      binding,
      requestedHost: name,
      generation,
      inputs,
      attempt: reservation && {
        id: reservation.id,
        owner: await currentOwner(),
      },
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

// A persisted route may name a host the current invocation did not select,
// so its configuration is resolved separately from the placement candidates.
async function routeHostConfig(d: Destination, host: string) {
  if (host === "local") return undefined;
  if (Object.hasOwn(d.hosts, host)) return d.hosts[host];
  const config = (await readConfig()).hosts?.[host];
  if (!config)
    throw new Error(
      `Unknown host ${host}. Add it with: taube config set hosts.${host} '{"ssh":"DESTINATION"}'`,
    );
  return bindSshHost(config);
}

async function selectReplayHost(
  p: Parsed,
  name: string,
  d: Destination,
  requestId: string,
): Promise<Selection> {
  const scope = await requestScope(p, requestId);
  const negotiate = async (host: string, expected?: string) => {
    return negotiateReplay({
      host,
      config: await routeHostConfig(d, host),
      expected,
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
    const prior = await readReplayRoute(scope, true);
    const fresh = (replaced?: ReplayRoute) =>
      newReplayRoute({ name, d, scope, inputs, prior: replaced, negotiate });
    if (!prior) return fresh();
    if (prior.binding === "classic") return fresh(prior);
    const env = {
      ...callerEnv(),
      TAUBE_REPLAY_LOOKUP: JSON.stringify({
        ...scope,
        flags: callerFlags(p),
        binding: prior.binding,
        generation: prior.generation,
      }),
    };
    // A route that does not match this request is released before the
    // receiver is asked anything about it.
    if (!matchesRoute(prior, name, inputs)) {
      await releasePrunedRoute(
        prior,
        scope,
        await routeHostConfig(d, prior.host),
        callerFlags(p),
      );
      return fresh(prior);
    }
    const { binding, fenced } = await negotiate(prior.host, prior.binding);
    if (prior.generation && !fenced) throw receiverHomeError();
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
    await checkHost(name, d.d.values.output, d.hosts);
  return { host: name };
}

async function forwardRemote(
  command: string,
  p: Parsed,
  hosts: Record<string, HostConfig>,
  host: string,
  req: RemoteRequest,
  d: DispatchDefaults,
) {
  if (!Object.hasOwn(hosts, host)) throw new Error(`Unknown host ${host}.`);
  const { args, file } = forwarded(command, p);
  if (command === "dispatch" && req.routeGeneration)
    args[0] = "_replay-dispatch";
  const results = remoteResults(command, p.positionals, p.values);
  if (results) args.push(...results.flags);
  const env = {
    ...callerEnv(),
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
  );
  return results ? results.exitCode(code) : code;
}
async function confirmSelection(code: number, selected: Selection) {
  const { routeScope, binding } = selected;
  if (code === 0 && routeScope && binding && binding !== "classic")
    await confirmReplayRoute(routeScope, binding, selected.routeGeneration);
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
  if (!name) throw new Error("Specify --host NAME or --host auto.");
  if (command === "dispatch" && name === "auto" && p.values.has("target"))
    return local([command, ...p.args], undefined, true);
  if (name === "local" && !p.get("repo") && !p.get("ref")) {
    placementArgs(p, name);
    return local([command, ...p.args]);
  }
  const dest = await destination(command, p, name);
  let selected: Selection;
  try {
    selected = await selectHost(command, p, name, dest);
  } catch (error) {
    if (!(error instanceof DispatchError)) throw error;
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
