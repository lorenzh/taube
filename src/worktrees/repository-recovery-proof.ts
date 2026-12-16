// Reads committed migration and archive proofs for the delivery and pruning consumers.
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readPrivateJson, receiverHomeId } from "../config/receiver-home.ts";
import { isRecord } from "../shared/record.ts";
import { missing, repositoriesDirectory } from "./repository-git.ts";
import { matchesMarker, readMarker } from "./repository-marker.ts";
import { unverifiedRepository } from "./repository-record.ts";
import {
  confirmedBinding,
  type RecoveryBinding,
  verifyPinnedRecoveryObjects,
} from "./repository-recovery-binding.ts";
import {
  assertRecoveryIdle,
  readRecoveryJournal,
  recoveryDigest,
  recoveryProofPath,
} from "./repository-recovery-journal.ts";
import { type Plan, validPlan } from "./repository-recovery-plan.ts";
import {
  directoryIdentity,
  sameIdentity,
  verifiedRepository,
} from "./repository-state.ts";

function markerFile(path: string) {
  return join(path, "taube-generation");
}

// Consumers call under the repository lock. An archive proves preservation,
// never delivery. Migration proof deliberately carries no deletion authority.
export async function repositoryRecoveryProof(
  id: string,
  operation: string,
  sessionId: string,
) {
  await assertRecoveryIdle(id);
  const raw = await readPrivateJson(await recoveryProofPath(id, operation));
  if (
    !isRecord(raw) ||
    !isRecord(raw.plan) ||
    !validPlan(raw.plan, id) ||
    raw.plan.operation !== operation ||
    raw.digest !== recoveryDigest(raw.plan)
  )
    return;
  const { plan } = raw;
  const binding = plan.bindings.find((item) => item.sessionId === sessionId);
  if (
    !binding ||
    (binding.receiverHomeId !== null &&
      binding.receiverHomeId !== (await receiverHomeId()))
  )
    return;
  await verifyProofLocation(plan, binding);
  return projectProof(plan, binding);
}

function projectProof(plan: Plan, binding: RecoveryBinding) {
  return {
    action: plan.action,
    sessionId: binding.sessionId,
    previous: binding.generation,
    previousContinuityToken: binding.continuityToken,
    repositoryId: binding.repositoryId,
    receiverHomeId: binding.receiverHomeId,
    source: binding.source,
    destinationId: binding.destinationId,
    objectFormat: binding.objectFormat,
    generation: plan.after.committed?.generation,
    continuityToken: plan.after.committed?.continuityToken,
    oid: binding.pin,
    ref: binding.ref,
    unresolved: !confirmedBinding(binding),
  };
}

async function verifyProofLocation(plan: Plan, binding: RecoveryBinding) {
  const common = join(repositoriesDirectory(), plan.id);
  if (plan.action === "adopt") {
    const { record } = await verifiedRepository(common);
    if (
      record.generation !== plan.after.committed?.generation ||
      record.continuityToken !== plan.after.committed?.continuityToken
    )
      throw unverifiedRepository();
    return;
  }
  const record = plan.before.committed;
  const quarantine = join(dirname(common), ".quarantine");
  const target = join(quarantine, `${plan.id}-${plan.operation}`);
  if (
    !record ||
    !(await directoryIdentity(quarantine)) ||
    !sameIdentity(
      await directoryIdentity(dirname(common)),
      record.cacheIdentity.root,
    ) ||
    !sameIdentity(
      await directoryIdentity(target),
      record.cacheIdentity.directory,
    ) ||
    !matchesMarker(await readMarker(markerFile(target)), record)
  )
    throw unverifiedRepository();
  await verifyPinnedRecoveryObjects(target, binding);
}

// Look up an archival hold release without trusting a session's current generation.
export async function archivedRepositoryBinding(
  id: string,
  sessionId: string,
  generation: number,
) {
  await assertRecoveryIdle(id);
  return findArchivedBinding(id, sessionId, generation);
}

// Recovery may consult older archives while its own intent holds the fence.
export async function priorArchiveDuringRecovery(
  plan: Plan,
  binding: RecoveryBinding,
) {
  const journal = await readRecoveryJournal(plan.id);
  if (
    !journal ||
    journal.complete ||
    recoveryDigest(journal.plan) !== recoveryDigest(plan) ||
    plan.bindings.some((active) => active.sessionId === binding.sessionId)
  )
    throw unverifiedRepository();
  return findArchivedBinding(plan.id, binding.sessionId, binding.generation);
}

async function findArchivedBinding(
  id: string,
  sessionId: string,
  generation: number,
) {
  const matches = [];
  for (const plan of await recoveryProofs(id)) {
    if (
      plan.action !== "set-aside" ||
      !plan.bindings.some(
        (binding) =>
          binding.sessionId === sessionId && binding.generation === generation,
      )
    )
      continue;
    const binding = plan.bindings.find(
      (item) => item.sessionId === sessionId && item.generation === generation,
    );
    if (
      !binding ||
      (binding.receiverHomeId !== null &&
        binding.receiverHomeId !== (await receiverHomeId()))
    )
      continue;
    await verifyProofLocation(plan, binding);
    matches.push(projectProof(plan, binding));
  }
  if (matches.length > 1) throw unverifiedRepository();
  return matches[0];
}

async function recoveryProofs(id: string) {
  const probe = await recoveryProofPath(
    id,
    "00000000-0000-0000-0000-000000000000",
  );
  const files = (await readdir(dirname(probe)).catch(missing)) ?? [];
  const plans = [];
  for (const file of files) {
    const match = /^([a-f0-9]{64})\.json\.([a-f0-9-]{36})\.proof$/.exec(file);
    if (match?.[1] !== id) continue;
    const raw = await readPrivateJson(await recoveryProofPath(id, match[2]));
    if (
      !isRecord(raw) ||
      !isRecord(raw.plan) ||
      !validPlan(raw.plan, id) ||
      raw.digest !== recoveryDigest(raw.plan) ||
      raw.plan.operation !== match[2]
    )
      throw unverifiedRepository();
    const plan = raw.plan;
    plans.push(plan);
  }
  return plans;
}

// Resolve the current binding from immutable provenance, through every committed
// adoption. Consumers hold the repository lock for this check and later use.
export async function migratedRepositoryBinding(
  id: string,
  sessionId: string,
  identity: {
    generation: number;
    continuityToken: string;
  },
) {
  await assertRecoveryIdle(id);
  const { record } = await verifiedRepository(
    join(repositoriesDirectory(), id),
  );
  const plans = (await recoveryProofs(id)).filter(
    (plan) => plan.action === "adopt",
  );
  let previous = identity;
  let proof: ReturnType<typeof projectProof> | undefined;
  for (
    let step = 0;
    step < plans.length && previous.generation < record.generation;
    step++
  ) {
    const candidates = plans.filter(
      (plan) =>
        plan.before.committed?.generation === previous.generation &&
        plan.before.committed.continuityToken === previous.continuityToken,
    );
    const [plan] = candidates;
    if (candidates.length !== 1 || !plan.after.committed) return;
    const binding = plan.bindings.find((item) => item.sessionId === sessionId);
    if (
      !binding ||
      (binding.receiverHomeId !== null &&
        binding.receiverHomeId !== (await receiverHomeId()))
    )
      return;
    proof = projectProof(plan, binding);
    previous = plan.after.committed;
  }
  if (
    previous.generation === record.generation &&
    previous.continuityToken === record.continuityToken
  )
    return proof;
}
