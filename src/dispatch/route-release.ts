// Receiver release proofs fence delayed route generations under the registration lock.
import { lstat, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  durableJson,
  readPrivateJson,
  receiverHomeError,
  syncDirectory,
  validReceiverHomeId,
  verifyReceiverHome,
} from "../config/receiver-home.ts";
import { requestConflict } from "../dispatch-error.ts";
import { removeSessionEndpoint } from "../session-channel.ts";
import { leasePath } from "../session-lease.ts";
import { ownerIsDead } from "../sessions.ts";
import {
  finishInterruptedRetirement,
  matchingRetirement,
  type RequestRegistration,
  type RequestScope,
  requestRegistrationPath,
  requestSession,
  startUncertain,
  unclaimedReservation,
  withRequestRegistration,
} from "./request-receipt.ts";

type RouteProof = RequestScope & { binding: string; generation: string };

function releasePath(scope: RequestScope, generation: string) {
  if (!validReceiverHomeId(generation)) throw receiverHomeError();
  return `${requestRegistrationPath(scope)}.${generation}.cancelled`;
}

export async function assertRouteOpen(
  scope: RequestScope,
  binding?: string,
  generation?: string,
) {
  if (generation === undefined) return;
  await verifyReceiverHome(binding);
  if ((await readPrivateJson(releasePath(scope, generation))) !== undefined)
    throw requestConflict(scope.requestId);
}

function sameCaller(
  left: RequestScope["caller"],
  right: Partial<RequestScope["caller"]> | undefined,
) {
  return (
    left.host === right?.host && left.conversationId === right.conversationId
  );
}

export async function proveUnclaimedOwner(pending: RequestRegistration) {
  if (!pending.sessionId || !(await ownerIsDead(pending.provisionalOwner)))
    throw startUncertain();
  const lease = leasePath(pending.sessionId);
  for (const path of [lease, `${lease}.lock`]) {
    const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (exists) throw startUncertain();
  }
  return pending.sessionId;
}

async function checkRelease(scope: RouteProof, registered: boolean) {
  await finishInterruptedRetirement(scope);
  const pending = await unclaimedReservation(scope);
  if (!pending && (await requestSession(scope))) throw startUncertain();
  const retired = await matchingRetirement(scope);
  if (registered && !retired) throw startUncertain();
  if (pending && pending.routeGeneration !== scope.generation)
    throw startUncertain();
  const candidate = pending && (await proveUnclaimedOwner(pending));
  return { candidate, retired };
}

export async function releaseReceiverRoute(
  scope: RouteProof,
  registered: boolean,
) {
  await verifyReceiverHome(scope.binding);
  const proofPath = releasePath(scope, scope.generation);
  return withRequestRegistration(scope, async () => {
    await verifyReceiverHome(scope.binding);
    const previous = (await readPrivateJson(proofPath)) as
      | { caller: RequestScope["caller"]; binding: string }
      | undefined;
    if (
      previous &&
      (!sameCaller(scope.caller, previous.caller) ||
        previous.binding !== scope.binding)
    )
      throw receiverHomeError();
    const { candidate, retired } = await checkRelease(scope, registered);
    // A delayed forwarding process checks this fence under the same lock.
    if (!previous)
      await durableJson(
        proofPath,
        { caller: scope.caller, binding: scope.binding },
        true,
      );
    else await syncDirectory(dirname(proofPath));
    if (candidate) {
      await removeSessionEndpoint(candidate);
      const path = requestRegistrationPath(scope);
      await rm(path, { force: true });
      await syncDirectory(dirname(path));
    }
    return {
      generation: scope.generation,
      receiverHomeId: scope.binding,
      status: retired ? "pruned" : "cancelled",
    };
  });
}
