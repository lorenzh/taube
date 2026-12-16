import type { DispatchFailure } from "./contract.ts";

export class DispatchError extends Error {
  readonly failure: DispatchFailure;
  constructor(message: string, failure: DispatchFailure) {
    super(message);
    this.failure = failure;
  }
}

export function requestConflict() {
  return new DispatchError(
    "Request ID already exists for this dispatcher and cannot be replayed.",
    { code: "request_id_conflict" },
  );
}
