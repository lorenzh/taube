// A route survives a dropped SSH response and is independent of slot reservations.
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type CallerFlags, callerEnv } from "../caller.ts";
import {
  durableJson,
  type ReceiverHomeReason,
  readPrivateJson,
  receiverHomeError,
  replayCapability,
  routeFenceCapability,
  syncDirectory,
  validReceiverHomeId,
} from "../config/receiver-home.ts";
import type { ResolvedCaller } from "../contract.ts";
import { startUncertain } from "../dispatch/request-receipt.ts";
import { releaseReceiverRoute } from "../dispatch/route-release.ts";
import type { HostConfig } from "../dispatch-defaults.ts";
import { DispatchError, requestConflict } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";
import { describe, type HostTarget, hostInfo } from "../host-status.ts";
import { place } from "../placement.ts";
import { withFileLock } from "../session-lease.ts";
import { currentOwner, type Owner, ownerState } from "../sessions.ts";
import { isRecord } from "../shared/record.ts";
import { sshProbe } from "../ssh.ts";
import { hostDiagnostic } from "./host-diagnostic.ts";
import { checkHostStatus } from "./preflight.ts";

export type RouteScope = {
  caller: ResolvedCaller;
  dispatcher: string;
  requestId: string;
};

export type ReplayRoute = {
  host: string;
  requestedHost: string;
  binding: string;
  inputs: string;
  generation?: string;
  attempt?: { id: string; owner: Owner };
  registered?: boolean;
  caller: Pick<ResolvedCaller, "host" | "conversationId">;
};

function routePath({ dispatcher, requestId }: RouteScope) {
  const name = createHash("sha256")
    .update(JSON.stringify([dispatcher, requestId]))
    .digest("hex");
  return join(taubeHome(), "request-routes", `${name}.json`);
}

// A route file is private state a later process trusts, so its shape is
// checked before any binding decision reads it.
function validReplayRoute(value: unknown): value is ReplayRoute {
  return (
    isRecord(value) &&
    typeof value.host === "string" &&
    typeof value.requestedHost === "string" &&
    typeof value.inputs === "string" &&
    (value.binding === "classic" || validReceiverHomeId(value.binding)) &&
    (value.generation === undefined || validReceiverHomeId(value.generation)) &&
    isRecord(value.caller) &&
    typeof value.caller.host === "string" &&
    typeof value.caller.conversationId === "string"
  );
}

// A classic record describes a receiver without replay, where the request ID
// is only a collection name. It never fences another caller or another host.
export async function readReplayRoute(
  scope: RouteScope,
  ignoreClassic = false,
) {
  const value = await readPrivateJson(routePath(scope)).catch(() => {
    throw receiverHomeError();
  });
  if (value === undefined) return;
  if (!validReplayRoute(value)) throw receiverHomeError();
  const route = value;
  if (
    !(ignoreClassic && route.binding === "classic") &&
    (route.caller.host !== scope.caller.host ||
      route.caller.conversationId !== scope.caller.conversationId)
  )
    throw requestConflict(scope.requestId);
  return route;
}

export async function saveReplayRoute(
  scope: RouteScope,
  route: Omit<ReplayRoute, "caller">,
) {
  await durableJson(routePath(scope), { ...route, caller: scope.caller });
}

export function withReplayRoute<T>(
  scope: RouteScope,
  action: () => Promise<T>,
) {
  return withFileLock(`${routePath(scope)}.lock`, action);
}

async function reachableReceiver(host: string, config?: HostConfig) {
  const info = await describe(host, config);
  // Named replay dispatch keeps the diagnostics every other host path gives.
  if (!info.reachable) throw new Error(hostDiagnostic(info));
  if (!info.compatible) throw new Error("incompatible host protocol");
  if (!info.status?.slots || !Array.isArray(info.status.adapters))
    throw new Error("incompatible host protocol");
  if (info.errorCode === "max_sessions_mismatch")
    throw new Error(`maxSessions mismatch for ${host}`);
  return info;
}

export async function negotiateReplay(input: {
  host: string;
  config?: HostConfig;
  required: boolean;
  env: Record<string, string>;
  expected?: string;
  // Set for a first named selection, so one probe also settles the adapter
  // the dispatch needs on that receiver.
  target?: HostTarget;
}) {
  const { host, config, required, env, expected } = input;
  const info = await reachableReceiver(host, config);
  if (input.target) checkHostStatus(info, input.target);
  if (expected === "classic") return { binding: expected, fenced: false };
  if (
    info.receiverHomeError ||
    (info.features !== undefined &&
      (!Array.isArray(info.features) ||
        info.features.some(
          (feature) => typeof feature !== "string" || !feature,
        ))) ||
    (info.canInitializeReplay !== undefined &&
      typeof info.canInitializeReplay !== "boolean") ||
    (info.receiverHomeId !== undefined &&
      !validReceiverHomeId(info.receiverHomeId))
  )
    throw receiverHomeError(
      (info.receiverHomeReason as ReceiverHomeReason) ?? "identity_malformed",
    );
  if (expected || info.features?.includes(replayCapability))
    return requireReplayIdentity(info, expected);
  if (info.canInitializeReplay) {
    // Only this probe carries the authorized bootstrap scope, so a classic
    // registration can be recognized here and nowhere earlier.
    const bootstrap = await describe(host, config, undefined, { env });
    if (bootstrap.replayState === "classic")
      throw requestConflict(bootstrap.name);
    return requireReplayIdentity(bootstrap);
  }
  if (required)
    throw new DispatchError("The receiver does not support request replay.", {
      code: "host_too_old",
    });
  return { binding: "classic", fenced: false };
}

function requireReplayIdentity(
  info: Awaited<ReturnType<typeof describe>>,
  expected?: string,
) {
  if (
    !validReceiverHomeId(info.receiverHomeId) ||
    !info.features?.includes(replayCapability) ||
    (expected && info.receiverHomeId !== expected)
  )
    throw receiverHomeError();
  return {
    binding: info.receiverHomeId,
    fenced: info.features.includes(routeFenceCapability),
  };
}

export async function routedState(
  route: ReplayRoute,
  scope: RouteScope,
  config: HostConfig | undefined,
  env: Record<string, string>,
) {
  const result =
    route.host === "local"
      ? await hostInfo([], undefined, { ...scope, binding: route.binding })
      : await describe(route.host, config, undefined, { env });
  if (!result.replayState || result.replayState === "unverified")
    throw receiverHomeError();
  return result.replayState;
}

// The recorded owner carries boot and start time, so a reused PID cannot
// make a dead caller look alive. Hosts without that evidence keep the
// conservative PID probe.
export async function routeAttemptAlive(attempt: ReplayRoute["attempt"]) {
  if (!attempt) return false;
  const state = await ownerState(attempt.owner);
  if (state !== "unknown") return state === "alive";
  try {
    process.kill(attempt.owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function retryAutoRoute(input: {
  prior: ReplayRoute;
  scope: RouteScope;
  hosts: Record<string, HostConfig>;
  target: string;
  wait: number;
  env: Record<string, string>;
}) {
  const { prior, scope, hosts, target, wait, env } = input;
  const { host, binding } = prior;
  const state = await routedState(prior, scope, hosts[host], env);
  if (state === "registered") {
    if (!prior.registered)
      await saveReplayRoute(scope, { ...prior, registered: true });
    return { host, binding };
  }
  if (state === "classic" || (state === "absent" && prior.registered))
    throw receiverHomeError();
  if (await routeAttemptAlive(prior.attempt))
    return { host, binding, attemptId: prior.attempt?.id };
  const reservation = await place({
    hosts,
    target,
    wait,
    labels: [],
    selected: host,
    replay: true,
  });
  try {
    await saveReplayRoute(scope, {
      ...prior,
      registered: false,
      attempt: { id: reservation.id, owner: await currentOwner() },
    });
    return { host, binding, reservation };
  } catch (error) {
    await reservation.finish(false);
    throw error;
  }
}

export async function confirmReplayRoute(
  scope: RouteScope,
  binding: string,
  generation?: string,
) {
  await withReplayRoute(scope, async () => {
    const route = await readReplayRoute(scope);
    if (
      route?.binding === binding &&
      route.generation === generation &&
      !route.registered
    )
      await saveReplayRoute(scope, { ...route, registered: true });
  });
}

export async function proveRouteRelease(
  route: ReplayRoute,
  scope: RouteScope,
  options: { config?: HostConfig; flags: CallerFlags; requirePrune?: boolean },
) {
  const { config, flags, requirePrune } = options;
  if (
    !validReceiverHomeId(route.generation) ||
    !validReceiverHomeId(route.binding)
  )
    throw receiverHomeError();
  if (route.host !== "local" && !config) throw receiverHomeError();
  const expected = {
    ...scope,
    binding: route.binding,
    generation: route.generation,
  };
  const registered = requirePrune || !!route.registered;
  const proof = config
    ? await remoteRelease(config, route.host, {
        ...expected,
        flags,
        registered,
      })
    : await releaseReceiverRoute(expected, registered);
  if (
    proof?.generation !== route.generation ||
    proof.receiverHomeId !== route.binding ||
    (proof.status !== "pruned" && (registered || proof.status !== "cancelled"))
  )
    throw receiverHomeError();
  return proof.status;
}

async function remoteRelease(
  config: HostConfig,
  host: string,
  input: RouteScope & {
    binding: string;
    generation: string;
    registered: boolean;
    flags: CallerFlags;
  },
) {
  const response = JSON.parse(
    await sshProbe(config, host, {
      env: {
        ...callerEnv(),
        TAUBE_REPLAY_RELEASE: JSON.stringify(input),
      },
    }),
  );
  if (response.failure?.code === "request_start_uncertain")
    throw startUncertain();
  if (response.failure?.code === "request_id_conflict") throw requestConflict();
  return response.replayRelease;
}

export async function removeReplayRoute(scope: RouteScope) {
  const path = routePath(scope);
  await rm(path, { force: true });
  // A release may repeat, and a caller home that never routed has no
  // directory to sync.
  await syncDirectory(dirname(path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function releasePrunedRoute(
  prior: ReplayRoute,
  scope: RouteScope,
  config: HostConfig | undefined,
  flags: CallerFlags,
) {
  if (!prior.generation) throw requestConflict(scope.requestId);
  try {
    await proveRouteRelease(prior, scope, {
      config,
      flags,
      requirePrune: true,
    });
    await removeReplayRoute(scope);
  } catch (error) {
    if (
      error instanceof DispatchError &&
      error.failure.code === "request_start_uncertain"
    )
      throw requestConflict(scope.requestId);
    throw error;
  }
}
