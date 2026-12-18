// Applies recovery under the cache lock and publishes proofs after durable commit.
import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  durableJson,
  readPrivateJson,
  syncDirectory,
  verifyReceiverHome,
} from "../config/receiver-home.ts";
import { repositoriesDirectory } from "./repository-git.ts";
import {
  matchesMarker,
  publishMarker,
  readMarker,
} from "./repository-marker.ts";
import {
  type RepositoryState,
  unverifiedRepository,
} from "./repository-record.ts";
import {
  assertQuiescent,
  changed,
  confirmedBinding,
  migrateBinding,
  migratedBinding,
  type RecoveryBinding,
  repositoryBindings,
  verifyRecoveryBinding,
} from "./repository-recovery-binding.ts";
import {
  assertRecoveryIdle,
  readRecoveryJournal,
  recoveryDigest,
  recoveryProofPath,
  writeRecoveryJournal,
} from "./repository-recovery-journal.ts";
import {
  type Options,
  type Plan,
  validPlan,
} from "./repository-recovery-plan.ts";
import {
  archivedRepositoryBinding,
  priorArchiveDuringRecovery,
} from "./repository-recovery-proof.ts";
import {
  directoryIdentity,
  quarantinedDirectory,
  readRepositoryState,
  sameIdentity,
  saveRepositoryState,
  verifiedRepository,
  verifyBare,
  verifyDirectory,
  withRepositoryLock,
} from "./repository-state.ts";

function markerFile(common: string) {
  return join(common, "taube-generation");
}

function snapshot(
  common: string,
  state: RepositoryState,
  bindings: RecoveryBinding[],
  options: Options,
) {
  return recoveryDigest({
    common,
    state,
    bindings,
    dispatcher: options.dispatcher,
    receiver: options.receiver,
  });
}

async function inspect(options: Options) {
  const { id } = options;
  const common = join(repositoriesDirectory(), id);
  const { state, record } = await verifiedRepository(common);
  await verifyBare(common);
  const bindings = await liveBindings(id);
  const sessions = await assertQuiescent(common, state, bindings);
  const failures: string[] = [];
  for (const binding of bindings) {
    await verifyRecoveryBinding(binding, {
      common,
      generation: record,
      sessions,
      dispatcher: options.dispatcher,
    }).catch(() => {
      failures.push(binding.sessionId);
    });
  }
  return {
    state,
    record,
    bindings,
    failures,
    previewToken: snapshot(common, state, bindings, options),
  };
}

async function liveBindings(id: string, plan?: Plan) {
  const bindings = await repositoryBindings(id);
  const known = new Set(plan?.bindings.map(({ sessionId }) => sessionId));
  const result = [];
  for (const binding of bindings) {
    if (known.has(binding.sessionId)) {
      result.push(binding);
      continue;
    }
    const archived = plan
      ? await priorArchiveDuringRecovery(plan, binding)
      : await archivedRepositoryBinding(
          id,
          binding.sessionId,
          binding.generation,
        );
    if (!archived) result.push(binding);
  }
  return result;
}

function publicPreview(input: Awaited<ReturnType<typeof inspect>>) {
  return {
    id: input.record.id,
    generation: input.record.generation,
    previewToken: input.previewToken,
    bindings: input.bindings.map((binding) => ({
      sessionId: binding.sessionId,
      canMigrate: !input.failures.includes(binding.sessionId),
      unresolved: !confirmedBinding(binding),
    })),
  };
}

function planRecovery(
  options: Options,
  input: Awaited<ReturnType<typeof inspect>>,
): Plan {
  const { action, previewToken, preserve, dispatcher, receiver } = options;
  const boundRoots = new Set(
    input.bindings.map((binding) => binding.rootSessionId),
  );
  const missing = Object.values(input.state.claims)
    .map((claim) => claim.owner.sessionId)
    .filter((sessionId) => !boundRoots.has(sessionId));
  if (missing.length) throw changed(missing);
  if (!action || (previewToken && previewToken !== input.previewToken))
    throw unverifiedRepository();
  if (input.failures.length) throw changed(input.failures);
  const unresolved = input.bindings
    .filter((binding) => !confirmedBinding(binding))
    .map(({ sessionId }) => sessionId)
    .sort();
  if (action === "set-aside" && (unresolved.length || preserve.length)) {
    if (
      previewToken !== input.previewToken ||
      recoveryDigest([...preserve].sort()) !== recoveryDigest(unresolved)
    )
      throw changed(unresolved);
  } else if (preserve.length) throw unverifiedRepository();
  const next = input.state.lastAllocatedGeneration + 1;
  if (!Number.isSafeInteger(next)) throw unverifiedRepository();
  const after =
    action === "adopt"
      ? {
          lastAllocatedGeneration: next,
          committed: {
            ...input.record,
            generation: next,
            continuityToken: randomUUID(),
          },
          claims: Object.fromEntries(
            Object.entries(input.state.claims).map(([id, claim]) => [
              id,
              { ...claim, generation: next },
            ]),
          ),
        }
      : {
          lastAllocatedGeneration: input.state.lastAllocatedGeneration,
          retiredRoot: input.record.cacheIdentity.root,
          claims: {},
        };
  return {
    id: options.id,
    action,
    operation: randomUUID(),
    before: input.state,
    after,
    bindings: input.bindings,
    previewToken: input.previewToken,
    preserve: [...preserve].sort(),
    dispatcher,
    receiver,
  };
}

function result(plan: Plan) {
  return {
    id: plan.id,
    action: plan.action,
    generation:
      plan.after.committed?.generation ?? plan.before.committed?.generation,
    sessions: plan.bindings.map(({ sessionId }) => sessionId),
    operation: plan.operation,
  };
}

async function verifyTransition(common: string, plan: Plan) {
  const state = await readRepositoryState(plan.id);
  const actual = recoveryDigest(state ?? null);
  if (
    actual !== recoveryDigest(plan.before) &&
    actual !== recoveryDigest(plan.after)
  )
    throw unverifiedRepository();
  const record = plan.before.committed;
  if (
    !record ||
    !sameIdentity(
      await directoryIdentity(dirname(common)),
      record.cacheIdentity.root,
    )
  )
    throw unverifiedRepository();
  return { record, published: actual === recoveryDigest(plan.after) };
}

async function verifyMigrationSnapshot(
  plan: Plan,
  next: NonNullable<RepositoryState["committed"]>,
  phase: "before" | "marker" | "published",
) {
  const current = await liveBindings(plan.id, plan);
  if (current.length !== plan.bindings.length) throw unverifiedRepository();
  let sawOld = false;
  for (const [index, binding] of plan.bindings.entries()) {
    const actual = recoveryDigest(current[index]);
    const old = actual === recoveryDigest(binding);
    const migrated = actual === recoveryDigest(migratedBinding(binding, next));
    if (
      (!old && !migrated) ||
      (phase === "published" && old) ||
      (migrated && (phase === "before" || sawOld))
    )
      throw changed([binding.sessionId]);
    sawOld ||= old;
  }
}

async function adopt(common: string, plan: Plan) {
  const { record: before, published } = await verifyTransition(common, plan);
  const next = plan.after.committed;
  if (!next) throw unverifiedRepository();
  await verifyDirectory(common, before);
  const marker = await readMarker(markerFile(common));
  const marked = matchesMarker(marker, next);
  if (!marked && (published || !matchesMarker(marker, before)))
    throw unverifiedRepository();
  await verifyBare(common);
  const phase = published ? "published" : "marker";
  await verifyMigrationSnapshot(plan, next, marked ? phase : "before");
  const sessions = await assertQuiescent(common, plan.before, plan.bindings);
  for (const binding of plan.bindings)
    await verifyRecoveryBinding(binding, {
      common,
      generation: before,
      sessions,
      dispatcher: plan.dispatcher,
    });
  if (!marked)
    await publishMarker(
      common,
      next,
      `${markerFile(common)}.${plan.operation}.tmp`,
    );
  await syncDirectory(common);
  for (const binding of plan.bindings) await migrateBinding(binding, next);
  await saveRepositoryState(plan.id, plan.after);
}

async function setAside(common: string, plan: Plan) {
  const { record: before, published } = await verifyTransition(common, plan);
  const directory = join(dirname(common), ".quarantine");
  await directoryIdentity(directory);
  const target = join(directory, `${plan.id}-${plan.operation}`);
  const active = await directoryIdentity(common);
  const path = active ? common : target;
  if (active && (published || (await directoryIdentity(target))))
    throw unverifiedRepository();
  if (
    !sameIdentity(
      await directoryIdentity(path),
      before.cacheIdentity.directory,
    ) ||
    !matchesMarker(await readMarker(markerFile(path)), before)
  )
    throw unverifiedRepository();
  const bindings = await liveBindings(plan.id, plan);
  if (recoveryDigest(bindings) !== recoveryDigest(plan.bindings))
    throw unverifiedRepository();
  const sessions = await assertQuiescent(common, plan.before, bindings, path);
  for (const binding of bindings)
    await verifyRecoveryBinding(binding, {
      common,
      repositoryPath: path,
      generation: before,
      sessions,
      dispatcher: plan.dispatcher,
    });
  if (active) {
    await quarantinedDirectory(common);
    await rename(common, target);
  }
  await syncDirectory(directory);
  await syncDirectory(dirname(common));
  // The intact archive and its manifest must be durable before the active
  // generation is released. The journal still fences delivery at this point.
  await saveProof(plan, published);
  await saveRepositoryState(plan.id, plan.after);
}

async function saveProof(plan: Plan, mustExist = false) {
  const file = await recoveryProofPath(plan.id, plan.operation);
  const proof = { plan, digest: recoveryDigest(plan) };
  const existing = await readPrivateJson(file);
  if (existing === undefined && !mustExist)
    await durableJson(file, proof, true);
  else if (
    existing === undefined ||
    recoveryDigest(existing) !== recoveryDigest(proof)
  )
    throw unverifiedRepository();
  else await syncDirectory(dirname(file));
}

async function finish(plan: Plan) {
  if (plan.receiver) await verifyReceiverHome(plan.receiver);
  const common = join(repositoriesDirectory(), plan.id);
  if (plan.action === "adopt") await adopt(common, plan);
  else await setAside(common, plan);
  await saveProof(plan);
  await writeRecoveryJournal(plan.id, plan, true);
  return result(plan);
}

export async function recoverRepository(options: Options) {
  const { id } = options;
  if (options.receiver) await verifyReceiverHome(options.receiver);
  if (!options.apply) {
    await assertRecoveryIdle(id);
    return publicPreview(await inspect(options));
  }
  // Inspect before opening the lock so a refused operation on a cold home
  // never creates lock or identity directories.
  const prior = await readRecoveryJournal(id);
  if (!prior) planRecovery(options, await inspect(options));
  return withRepositoryLock(id, async () => {
    const resumed = await resumeRecovery(options);
    if (resumed) return resumed;
    const plan = planRecovery(options, await inspect(options));
    await writeRecoveryJournal(id, plan, false);
    return finish(plan);
  });
}

async function resumeRecovery(options: Options) {
  const { id, action, dispatcher, receiver, previewToken, preserve } = options;
  const journal = await readRecoveryJournal(id);
  if (!journal) return;
  const { plan } = journal;
  if (!validPlan(plan, id)) throw unverifiedRepository();
  const matches =
    plan.action === action &&
    plan.dispatcher === dispatcher &&
    plan.receiver === receiver &&
    (!previewToken || plan.previewToken === previewToken) &&
    recoveryDigest([...preserve].sort()) === recoveryDigest(plan.preserve);
  if (!journal.complete) {
    if (!matches || (plan.preserve.length && !previewToken))
      throw unverifiedRepository();
    return finish(plan);
  }
  if (
    matches &&
    recoveryDigest((await readRepositoryState(id)) ?? null) ===
      recoveryDigest(plan.after)
  )
    return result(plan);
}
