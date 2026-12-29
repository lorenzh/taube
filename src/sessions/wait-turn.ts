// Waits for one exact turn, including explicitly cancelled turns.
import type { SessionRecord } from "../contract.ts";
import { noResultFile } from "../result-file.ts";
import {
  isTerminal,
  publicSession,
  readCurrentSessionState,
  sessionRecordPath,
} from "../sessions.ts";
import { readExactTurn, type readLatestTurnText } from "../turn-history.ts";

export function parseWaitTimeout(timeout?: string) {
  const timeoutMs = timeout === undefined ? undefined : Number(timeout);
  if (
    timeoutMs !== undefined &&
    (!/^\d+$/.test(timeout ?? "") || timeoutMs < 1 || timeoutMs > 2_147_483_647)
  )
    throw new Error(
      "--timeout-ms must be a positive integer up to 2147483647.",
    );

  return timeoutMs;
}

async function exactTurnOf(session: SessionRecord, number: number) {
  try {
    return await readExactTurn(session, number);
  } catch (error) {
    // The journal appears with the first turn.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function exactTurnEntry(
  session: SessionRecord,
  {
    turn,
    result,
  }: {
    turn: Pick<
      NonNullable<Awaited<ReturnType<typeof readExactTurn>>>["turn"],
      "number" | "status" | "stopReason" | "finishedAt" | "interruptedBy"
    >;
    result: Awaited<ReturnType<typeof readLatestTurnText>>["result"];
  },
  includeResult: boolean,
) {
  const { number, status, stopReason, finishedAt, interruptedBy } = turn;
  return {
    ...noResultFile,
    ...publicSession(session),
    turnNumber: number,
    exactTurn: {
      number,
      status,
      stopReason,
      finishedAt,
      ...(interruptedBy && { interruptedBy }),
    },
    ...(includeResult ? { result } : {}),
  };
}

// Waits for turn N of one run, also when an interrupt ended it.
export async function waitForExactTurn(
  selected: SessionRecord,
  number: number,
  {
    timeout,
    includeResult = false,
  }: { timeout?: string; includeResult?: boolean },
) {
  const timeoutMs = parseWaitTimeout(timeout);
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  const path = sessionRecordPath(selected);
  for (;;) {
    // The runner flushes the journal before it publishes a terminal record.
    const { session, cancelledTurns } = await readCurrentSessionState(path);
    if (session.id !== selected.id)
      throw new Error(`Session ${selected.id} no longer exists.`);
    const exact = await exactTurnOf(session, number);
    if (exact && exact.turn.status !== "running")
      return { sessions: [exactTurnEntry(session, exact, includeResult)] };
    const cancelledTurn = cancelledTurns?.find(
      (turn) => turn.number === number,
    );
    if (cancelledTurn) {
      const turn = {
        ...cancelledTurn,
        status: "interrupted" as const,
        stopReason: "cancelled",
      };
      return {
        sessions: [
          exactTurnEntry(session, { turn, result: null }, includeResult),
        ],
      };
    }
    if (isTerminal(session.status))
      throw new Error(`Session ${session.id} has no turn ${number}.`);
    if (Date.now() >= deadline)
      throw new Error(
        `Timed out after ${timeoutMs} ms waiting for turn ${number} of session ${session.id}.`,
      );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))),
    );
  }
}
