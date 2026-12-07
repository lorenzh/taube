import { noResultFile, resultPaths, writeResultFile } from "./result-file.ts";
import { watchSessions } from "./session-watch.ts";
import {
  findSessionByRequestId,
  matchesStatus,
  type SessionRecord,
} from "./sessions.ts";
import { sessionTargetAliases } from "./targets.ts";
import { readLatestTurnText } from "./turn-history.ts";
import { conversationSnapshot } from "./wait-conversation.ts";

type WaitOptions = {
  dispatcher: string | null;
  matchesCaller?: (session: SessionRecord) => boolean;
  ids: string[];
  requestIds: string[];
  aliasIds?: string[];
  exact?: boolean;
  matchesAlias?: (session: SessionRecord, source: SessionRecord) => boolean;
  onMissingRequest?: (sessions: SessionRecord[], name: string) => Promise<void>;
  any?: boolean;
  timeout?: string;
  resultFile?: string;
  resultDir?: string;
  includeResult?: boolean;
  includeResponse?: boolean;
  includeFinalResponse?: boolean;
};

type SelectedSession = SessionRecord & { followedFrom?: string };

type WaitSession = SelectedSession & {
  turnNumber: number | null;
  response?: string | null;
  finalResponse?: string | null;
  result?: Awaited<ReturnType<typeof readLatestTurnText>>["result"];
};
type WaitResult<T = WaitSession> = {
  sessions: T[];
  pendingSessionIds?: string[];
  pendingRequestIds?: string[];
};

export async function waitForSessions({
  dispatcher,
  matchesCaller,
  ids,
  requestIds,
  aliasIds = [],
  exact = false,
  matchesAlias,
  onMissingRequest,
  any,
  timeout,
  resultFile,
  resultDir,
  includeResult = false,
  includeResponse = false,
  includeFinalResponse = false,
}: WaitOptions): Promise<WaitResult> {
  if (ids.length === 0 && requestIds.length === 0 && aliasIds.length === 0) {
    if (resultFile) throw new Error("Use --result-dir with several sessions.");
    throw new Error(
      "Provide a Taube session ID or --request-id NAME or --alias NAME.",
    );
  }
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

  const targetAliases = exact
    ? new Map<string, string>()
    : await sessionTargetAliases();
  const inScope = (s: SessionRecord) =>
    (dispatcher === null || s.dispatcher === dispatcher) &&
    (!matchesCaller || matchesCaller(s));
  const names = new Set(requestIds);
  const registered = new Map<string, string>();
  const controller = new AbortController();
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => controller.abort(), timeoutMs);
  let pending = "the initial session snapshot";
  let result: WaitResult<SelectedSession> | undefined;
  try {
    for await (const event of watchSessions({
      dispatcher: null,
      signal: controller.signal,
      snapshots: true,
    })) {
      if (event.type !== "snapshot") continue;
      const { byId, latest } = conversationSnapshot(
        event.sessions,
        targetAliases,
      );
      const selected = new Map<string, SelectedSession>();
      function select(id: string, alias = false) {
        const source = byId.get(id);
        const allowed = (s: SessionRecord) =>
          alias ? !!source && (matchesAlias?.(s, source) ?? true) : inScope(s);
        if (!source || !allowed(source))
          throw new Error(`Session ${id} was not found in the selected scope.`);
        const session = exact ? source : latest(source, allowed);
        if (!selected.has(session.id))
          selected.set(
            session.id,
            session.id === id ? session : { ...session, followedFrom: id },
          );
      }
      for (const id of new Set(ids)) select(id);
      for (const id of new Set(aliasIds)) select(id, true);
      const unregistered: string[] = [];
      const requestSessions = matchesCaller
        ? event.sessions.filter(matchesCaller)
        : event.sessions;
      for (const name of names) {
        const registeredId = registered.get(name);
        if (registeredId) {
          select(registeredId);
          continue;
        }
        const session = findSessionByRequestId(
          requestSessions,
          name,
          dispatcher,
        );
        if (session) {
          if (!exact) registered.set(name, session.id);
          select(session.id);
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
      if (resultFile && selected.size + unregistered.length > 1)
        throw new Error("Use --result-dir with several sessions.");
      const finished: SelectedSession[] = [];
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
  const paths = resultDir && resultPaths(resultDir, result.sessions);
  const sessions = await Promise.all(
    result.sessions.map(async (session, index) => {
      const path = resultFile || paths?.[index];
      const completedResult = includeResult && session.status === "completed";
      const text = await readLatestTurnText(
        session.id,
        includeResponse || !!path,
        includeFinalResponse || !!path,
        completedResult,
      ).catch((error) => {
        // Metadata-only waits still report the outcome if a journal is unreadable.
        if (path || includeResponse || includeFinalResponse || completedResult)
          throw error;
        return {
          turnNumber: null,
          response: undefined,
          finalResponse: undefined,
          result: undefined,
        };
      });
      const file = path
        ? await writeResultFile(path, text, !!resultDir)
        : undefined;
      const { resultFileError, ...record } = session;
      return {
        ...noResultFile,
        ...record,
        ...(file ?? (resultFileError ? { resultFileError } : {})),
        turnNumber: text.turnNumber,
        ...(includeResult ? { result: text.result ?? null } : {}),
        ...(includeResponse ? { response: text.response } : {}),
        ...(includeFinalResponse ? { finalResponse: text.finalResponse } : {}),
      };
    }),
  );
  return { ...result, sessions };
}
