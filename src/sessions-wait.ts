import { loadGroup, selectMembers } from "./groups.ts";
import { noResultFile, resultPaths, writeResultFile } from "./result-file.ts";
import { watchSessions } from "./session-watch.ts";
import {
  findSessionByRequestId,
  isTerminal,
  listSessions,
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

function parseWaitTimeout(timeout?: string) {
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

  const timeoutMs = parseWaitTimeout(timeout);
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
  const sessions = await waitEntries(result.sessions, {
    resultDir,
    resultFile,
    includeResult,
    includeResponse,
    includeFinalResponse,
  });
  return { ...result, sessions };
}
async function waitEntries(
  records: SelectedSession[],
  {
    resultDir,
    resultFile,
    includeResult,
    includeResponse,
    includeFinalResponse,
  }: Pick<
    WaitOptions,
    | "resultDir"
    | "resultFile"
    | "includeResult"
    | "includeResponse"
    | "includeFinalResponse"
  >,
) {
  const paths = resultDir && resultPaths(resultDir, records);
  return Promise.all(
    records.map(async (session, index) => {
      const path = resultFile || paths?.[index];
      const completedResult = includeResult && session.status === "completed";
      const text = await readLatestTurnText(
        session.id,
        includeResponse || !!path,
        includeFinalResponse || !!path,
        !!completedResult,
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
}

export async function waitForGroup(name: string, options: WaitOptions) {
  if (options.resultFile)
    throw new Error("Use --result-dir with several sessions.");
  const ms = parseWaitTimeout(options.timeout);
  const aliases = options.exact
    ? new Map<string, string>()
    : await sessionTargetAliases();
  const controller = new AbortController();
  const timer =
    ms === undefined ? undefined : setTimeout(() => controller.abort(), ms);
  let pending: string[] = [];
  try {
    let claim = await loadGroup(
      options.dispatcher,
      name,
      options.dispatcher === null,
      options.matchesCaller
        ? new Set(
            (await listSessions())
              .filter(options.matchesCaller)
              .map((s) => s.id),
          )
        : undefined,
    );
    pending = claim.members.map((m) => m.label);
    for await (const event of watchSessions({
      dispatcher: null,
      signal: controller.signal,
      snapshots: true,
    })) {
      if (event.type !== "snapshot") continue;
      let records = event.sessions;
      if (claim.phase === "registering") {
        claim = await loadGroup(claim.dispatcher, name);
        records = await listSessions();
      }
      const { latest } = conversationSnapshot(records, aliases);
      const selected = selectMembers(claim, records, options.matchesCaller).map(
        (s) => {
          if (!s || "registrationError" in s || options.exact) return s;
          const next = latest(
            s,
            (item) =>
              item.dispatcher === claim.dispatcher &&
              (options.matchesCaller?.(item) ?? true),
          );
          return next.id === s.id ? s : { ...next, followedFrom: s.id };
        },
      );
      const unfinished = selected.flatMap((s, i) =>
        !s || !isTerminal(s.status)
          ? [
              {
                id: s && "id" in s ? s.id : claim.members[i].sessionId,
                label: claim.members[i].label,
              },
            ]
          : [],
      );
      pending = unfinished.map((m) => m.label);
      if (
        unfinished.length &&
        (!options.any || unfinished.length === selected.length)
      )
        continue;
      const done = selected
        .filter((s) => s !== undefined)
        .filter((s) => isTerminal(s.status));
      const hydrated = await waitEntries(
        done.filter((s): s is SelectedSession => "id" in s),
        options,
      );
      const sessions = [
        ...hydrated,
        ...done.filter((s) => "registrationError" in s),
      ].sort((a, b) => (a.group?.index ?? 0) - (b.group?.index ?? 0));
      const count = (status: string) =>
        sessions.filter((s) => s.status === status).length;
      return {
        group: {
          id: name,
          size: selected.length,
          completed: count("completed"),
          failed: count("failed"),
          interrupted: count("interrupted"),
        },
        sessions,
        ...(options.any
          ? {
              pendingSessionIds: unfinished.map((m) => m.id),
              pendingRequestIds: [],
            }
          : {}),
      };
    }
  } finally {
    clearTimeout(timer);
  }
  throw new Error(
    `Timed out after ${ms} ms waiting for group members ${pending.join(", ")}.`,
  );
}
