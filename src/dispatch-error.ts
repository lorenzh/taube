import type { DispatchFailure } from "./contract.ts";

export class DispatchError extends Error {
  readonly failure: DispatchFailure;
  // A failure code reaches the caller. The reason keeps the local diagnosis
  // that produced it, which the code alone cannot carry.
  readonly reason?: string;
  constructor(
    message: string,
    failure: DispatchFailure,
    details: { reason?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: details.cause });
    this.failure = failure;
    this.reason = details.reason;
  }
}

export function isWorktreeFailure(failure?: DispatchFailure) {
  return (
    failure?.code === "worktree_not_a_repository" ||
    failure?.code === "worktree_base_unknown"
  );
}

export function requestConflict(requestId?: string | null) {
  return new DispatchError(
    `Request ID ${requestId ? `${requestId} ` : ""}already exists for this dispatcher and names a different request.`,
    { code: "request_id_conflict" },
  );
}
