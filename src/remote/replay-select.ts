// Chooses the receiver of a remote command and keeps a replayable request on
// the receiver it first reached.
import { randomUUID } from "node:crypto";
import { type CallerFlags, callerEnv, resolveCaller } from "../caller.ts";
import { receiverHomeError } from "../config/receiver-home.ts";
import { classifyReplay } from "../dispatch/request-receipt.ts";
import { readConfig } from "../dispatch-defaults.ts";
import { place } from "../placement.ts";
import { currentOwner } from "../sessions.ts";
import type { SshHostConfig } from "../ssh.ts";
import {
  approvedHost,
  connectionRequired,
  NoEligibleHost,
  type Rejection,
} from "./placement-policy.ts";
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
} from "./replay-route.ts";

// Printed once when the receiver cannot replay a receipt, so the caller sees
// the documented fallback before the dispatch runs.
export const replayUnsupportedNotice =
  "taube: receipt replay unsupported; collect with sessions wait --request-id.";

export type Destination = {
  hosts: Record<string, SshHostConfig>;
  placement: { labels: string[]; wait: number; excluded?: Rejection[] };
  repo?: { url: string; ref: string };
  target?: string;
  // Verifies a named receiver. Replay selection decides when a check applies;
  // the caller owns what a check means for the requested project and target.
  checkNamedHost: (name: string) => Promise<void>;
};

// The parsed remote flags replay selection reads. Structural, because
// src/remote/ does not import the command modules.
type Parsed = {
  get: (name: string) => string | undefined;
  values: Map<string, string[]>;
};

function requestScope(p: Parsed, requestId: string): Promise<RouteScope> {
  const flags = callerFlags(p);
  const caller = resolveCaller(process.env, flags);
  return import("../session-cli.ts").then(({ replayDispatcher }) => ({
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

type Reservation = Awaited<ReturnType<typeof place>>;
export type Selection = {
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
  const { hosts, hostPolicies } = await readConfig();
  const config = hosts && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
  if (!config)
    throw new Error(
      `Unknown host ${host}. Add it with: taube config set hosts.${host} '{"ssh":"DESTINATION"}'`,
    );
  const bound = await approvedHost(host, config, hostPolicies);
  if (!bound) throw new NoEligibleHost([connectionRequired(host)]);
  return bound;
}

async function selectReplayHost(
  p: Parsed,
  name: string,
  d: Destination,
  requestId: string,
): Promise<Selection> {
  const scope = await requestScope(p, requestId);
  const negotiate = async (host: string, expected?: string) => {
    if (name === "auto" && host !== "local" && !Object.hasOwn(d.hosts, host))
      throw new NoEligibleHost([
        d.placement.excluded?.find((h) => h.name === host) ??
          connectionRequired(host),
      ]);
    return negotiateReplay({
      host,
      config: await routeHostConfig(d, host),
      expected,
      localSource: p.values.has("repo-local"),
      required: p.values.has("repo-local") || !!d.repo || name === "auto",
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

export async function selectHost(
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
      localSource: p.values.has("repo-local"),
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
  if (name !== "local" && command === "dispatch") await d.checkNamedHost(name);
  return { host: name };
}

// A successful run keeps the route it used, so a retry addresses the same
// receiver instead of placing the request again.
export async function confirmSelection(code: number, selected?: Selection) {
  const { routeScope, binding } = selected ?? {};
  if (code === 0 && routeScope && binding && binding !== "classic")
    await confirmReplayRoute(routeScope, binding, selected?.routeGeneration);
}

export function replayRequest(selection: Selection) {
  return {
    reservation: selection.reservation?.id ?? selection.attemptId,
    replayBinding: selection.binding,
    routeGeneration: selection.routeGeneration,
  };
}
