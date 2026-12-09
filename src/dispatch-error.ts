import type { DispatchFailure } from "./contract.ts";

export class DispatchError extends Error {
  readonly failure: DispatchFailure;
  constructor(message: string, failure: DispatchFailure) {
    super(message);
    this.failure = failure;
  }
}
