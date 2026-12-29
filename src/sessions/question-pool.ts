// Each question holds a SQLite slot until settlement. Process exit releases the lock.
import { join } from "node:path";
import { taubeHome } from "../home.ts";
import { withFileLock } from "../session-lease.ts";

export class QuestionCapacityBusy extends Error {
  constructor() {
    super("Pending question capacity exhausted.");
  }
}

export async function reserveQuestionSlot(
  capacity: number,
  signal: AbortSignal,
) {
  for (let index = 0; index < capacity; index++) {
    signal.throwIfAborted();
    const held = Promise.withResolvers<boolean>();
    const released = Promise.withResolvers<void>();
    const lock = withFileLock(
      join(taubeHome(), "questions", `slot-${index}.lock`),
      async () => {
        held.resolve(true);
        await released.promise;
      },
      0,
    );
    void lock.then(() => held.resolve(false), held.reject);
    if (!(await held.promise)) continue;
    return async () => {
      released.resolve();
      await lock;
    };
  }
}
