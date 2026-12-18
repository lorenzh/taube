// Defines and validates the durable recovery plan shared by recovery and proof readers.

import { type RepositoryState, validState } from "./repository-record.ts";
import {
  type RecoveryBinding,
  validRecoveryBinding,
} from "./repository-recovery-binding.ts";
import { recoveryDigest } from "./repository-recovery-journal.ts";

type Action = "adopt" | "set-aside";
export type Options = {
  id: string;
  action?: Action;
  apply?: boolean;
  previewToken?: string;
  preserve: string[];
  dispatcher?: string;
  receiver?: string;
};
export type Plan = {
  id: string;
  action: Action;
  operation: string;
  before: RepositoryState;
  after: RepositoryState;
  bindings: RecoveryBinding[];
  previewToken: string;
  preserve: string[];
  dispatcher?: string;
  receiver?: string;
};

export function validPlan(
  value: Record<string, unknown>,
  id: string,
): value is Record<string, unknown> & Plan {
  const shape =
    value.id === id &&
    ["adopt", "set-aside"].includes(String(value.action)) &&
    typeof value.operation === "string" &&
    /^[a-f0-9-]{36}$/.test(value.operation) &&
    typeof value.previewToken === "string" &&
    Array.isArray(value.preserve) &&
    value.preserve.every((id) => typeof id === "string") &&
    validState(value.before, id) &&
    validState(value.after, id) &&
    Array.isArray(value.bindings) &&
    value.bindings.every(validRecoveryBinding);
  return shape && validTransition(value as unknown as Plan);
}

function validTransition(plan: Plan) {
  const { before, after, bindings } = plan;
  const old = before.committed;
  if (!old || before.replacement) return false;
  const ids = new Set(bindings.map((binding) => binding.sessionId));
  if (
    ids.size !== bindings.length ||
    bindings.some(
      (binding) =>
        binding.repositoryId !== plan.id ||
        binding.generation !== old.generation ||
        binding.continuityToken !== old.continuityToken ||
        binding.dispatcher !== plan.dispatcher,
    )
  )
    return false;
  if (plan.action === "set-aside")
    return (
      !after.committed &&
      !after.pending &&
      !after.replacement &&
      after.lastAllocatedGeneration === before.lastAllocatedGeneration &&
      recoveryDigest(after.retiredRoot) ===
        recoveryDigest(old.cacheIdentity.root)
    );
  const next = after.committed;
  if (
    !next ||
    next.generation !== before.lastAllocatedGeneration + 1 ||
    next.continuityToken === old.continuityToken ||
    after.replacement ||
    plan.preserve.length
  )
    return false;
  return (
    recoveryDigest({
      ...old,
      generation: next.generation,
      continuityToken: next.continuityToken,
    }) === recoveryDigest(next)
  );
}
