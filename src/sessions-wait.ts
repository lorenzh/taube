import { watchSessions } from "./session-watch.ts";
import {
  findSessionByRequestId,
  matchesStatus,
  type SessionRecord,
} from "./sessions.ts";
import { readLatestTurnText } from "./turn-history.ts";

type WaitOptions = {
  dispatcher: string | null;
  matchesCaller?: (session: SessionRecord) => boolean;
  ids: string[];
  requestIds: string[];
  aliasIds?: string[];
  onMissingRequest?: (sessions: SessionRecord[], name: string) => Promise<void>;
  any?: boolean;
  timeout?: string;
  includeResult?: boolean;
  includeResponse?: boolean;
  includeFinalResponse?: boolean;
};

type WaitSession = SessionRecord & {
  response?: string | null;
  finalResponse?: string | null;
  result?: Awaited<ReturnType<typeof readLatestTurnText>>["result"];
};
type WaitResult = {
  sessions: WaitSession[];
  pendingSessionIds?: string[];
  pendingRequestIds?: string[];
};

export async function waitForSessions({
  dispatcher,
  matchesCaller,
  ids,
  requestIds,
  aliasIds = [],
  onMissingRequest,
  any,
  timeout,
  includeResult = false,
  includeResponse = false,
  includeFinalResponse = false,
}: WaitOptions): Promise<WaitResult> {
  if (ids.length === 0 && requestIds.length === 0 && aliasIds.length === 0)
    throw new Error(
      "Provide a Taube session ID or --request-id NAME or --alias NAME.",
    );
  if (ids.some((id) => !id.trim()))
    throw new Error("Taube session IDs must be non-empty.");
  if (requestIds.some((id) => !id.trim()))
    throw new Error("--request-id needs a non-empty name.");

  const timeoutMs = timeout === undefined ? undefined : Number(timeout);
  if (
    timeoutMs !== undefined &&
    (!/^\d+$/.test(timeout ?? "") || timeoutMs < 1 || timeoutMs > 2_147_483_647)
  )
    throw new Error(
      "--timeout-ms must be a positive integer up to 2147483647.",
    );

  const sessionIds = new Set([...ids, ...aliasIds]);
  const scopedIds = new Set(ids);
  const names = new Set(requestIds);
  const controller = new AbortController();
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => controller.abort(), timeoutMs);
  let pending = "the initial session snapshot";
  let result: WaitResult | undefined;
  try {
    for await (const event of watchSessions({
      dispatcher: aliasIds.length || onMissingRequest ? null : dispatcher,
      signal: controller.signal,
      snapshots: true,
    })) {
      if (event.type !== "snapshot") continue;
      const byId = new Map(
        event.sessions.map((session) => [session.id, session]),
      );
      const selected = new Map<string, SessionRecord>();
      for (const id of sessionIds) {
        const session = byId.get(id);
        if (
          !session ||
          (scopedIds.has(id) &&
            ((dispatcher !== null && session.dispatcher !== dispatcher) ||
              (matchesCaller && !matchesCaller(session))))
        )
          throw new Error(`Session ${id} was not found in the selected scope.`);
        selected.set(id, session);
      }
      const unregistered: string[] = [];
      const requestSessions = matchesCaller
        ? event.sessions.filter(matchesCaller)
        : event.sessions;
      for (const name of names) {
        const session = findSessionByRequestId(
          requestSessions,
          name,
          dispatcher,
        );
        if (session) {
          selected.set(session.id, session);
        } else {
          await onMissingRequest?.(event.sessions, name);
          if (matchesCaller)
            throw new Error(
              `Request ID ${JSON.stringify(name)} was not found in the selected scope.`,
            );
          if (dispatcher === null)
            throw new Error(
              `Request ID ${JSON.stringify(name)} was not found. Use --dispatcher ID or --mine to wait for registration.`,
            );
          unregistered.push(name);
        }
      }
      const finished: SessionRecord[] = [];
      const running: string[] = [];
      for (const session of selected.values()) {
        if (matchesStatus(session, "finished")) finished.push(session);
        else running.push(session.id);
      }
      if (any ? finished.length > 0 : !unregistered.length && !running.length) {
        result = any
          ? {
              sessions: finished,
              pendingSessionIds: running,
              pendingRequestIds: unregistered,
            }
          : { sessions: finished };
        break;
      }
      pending = [
        unregistered.length &&
          `request IDs ${unregistered.map((name) => JSON.stringify(name)).join(", ")} to register with dispatcher ${JSON.stringify(dispatcher)}`,
        running.length && `sessions ${running.join(", ")} to finish`,
      ]
        .filter(Boolean)
        .join(" and ");
    }
  } finally {
    clearTimeout(timer);
  }
  if (!result)
    throw new Error(
      `Timed out after ${timeoutMs} ms waiting for ${pending}. Check the selectors or increase --timeout-ms.`,
    );
  if (!includeResponse && !includeFinalResponse && !includeResult)
    return result;
  result.sessions = await Promise.all(
    result.sessions.map(async (session) => {
      const completedResult = includeResult && session.status === "completed";
      if (!includeResponse && !includeFinalResponse && !completedResult)
        return { ...session, result: null };
      const text = await readLatestTurnText(
        session.id,
        includeResponse,
        includeFinalResponse,
        completedResult,
      );
      return {
        ...session,
        ...(includeResult ? { result: null } : {}),
        ...text,
      };
    }),
  );
  return result;
}
