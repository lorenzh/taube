import type { SessionRecord } from "./contract.ts";
import { requestSession } from "./dispatch/request-receipt.ts";
import { loadGroup, selectMembers } from "./groups.ts";
import { noResultFile, resultPaths, writeResultFile } from "./result-file.ts";
import { watchSessions } from "./session-watch.ts";
import { parseWaitTimeout } from "./sessions/wait-turn.ts";
import {
  findSessionByRequestId,
  isTerminal,
  listSessions,
  matchesStatus,
  publicSession,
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
  untilQuestion?: boolean;
  timeout?: string;
  resultFile?: string;
  resultDir?: string;
  singleResult?: boolean;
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
type PendingRequest = {
  sessionId: string;
  requestId: string | null;
  label: string | null;
};

type WaitResult<T = WaitSession> = {
  sessions: T[];
  pendingSessionIds?: string[];
  pendingRequestIds?: string[];
  pendingRequests?: PendingRequest[];
};

function checkSelectors({
  ids,
  requestIds,
  aliasIds = [],
  resultFile,
}: Pick<WaitOptions, "ids" | "requestIds" | "aliasIds" | "resultFile">) {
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
}

type SnapshotSelection = {
  selected: Map<string, { session: SelectedSession; request: PendingRequest }>;
  unregistered: string[];
};

async function selectSnapshot(
  sessions: SessionRecord[],
  targetAliases: Map<string, string>,
  registered: Map<string, string>,
  options: WaitOptions,
): Promise<SnapshotSelection> {
  const { dispatcher, matchesCaller, exact = false, matchesAlias } = options;
  const { byId, latest } = conversationSnapshot(sessions, targetAliases);
  const inScope = (s: SessionRecord) =>
    (dispatcher === null || s.dispatcher === dispatcher) &&
    (!matchesCaller || matchesCaller(s));
  const selected: SnapshotSelection["selected"] = new Map();
  function select(id: string, alias = false, requestId: string | null = null) {
    const source = byId.get(id);
    const allowed = (s: SessionRecord) =>
      alias ? !!source && (matchesAlias?.(s, source) ?? true) : inScope(s);
    if (!source || !allowed(source))
      throw new Error(`Session ${id} was not found in the selected scope.`);
    const session = exact ? source : latest(source, allowed);
    const previous = selected.get(session.id);
    selected.set(session.id, {
      session:
        previous?.session ??
        (session.id === id ? session : { ...session, followedFrom: id }),
      request: {
        sessionId: session.id,
        requestId: previous?.request.requestId ?? requestId,
        label:
          session.group?.label ??
          previous?.request.label ??
          source.group?.label ??
          null,
      },
    });
  }
  for (const id of new Set(options.ids)) select(id);
  for (const id of new Set(options.aliasIds ?? [])) select(id, true);
  const unregistered: string[] = [];
  const requestSessions = matchesCaller
    ? sessions.filter(matchesCaller)
    : sessions;
  for (const name of new Set(options.requestIds)) {
    const id =
      registered.get(name) ??
      findSessionByRequestId(requestSessions, name, dispatcher)?.id;
    if (id) {
      if (!exact) registered.set(name, id);
      const source = byId.get(id);
      if (source)
        await requestSession({
          dispatcher: source.dispatcher,
          requestId: name,
        });
      select(id, false, name);
      continue;
    }
    await onMissingRequest(sessions, name, options);
    unregistered.push(name);
  }
  return { selected, unregistered };
}

async function onMissingRequest(
  sessions: SessionRecord[],
  name: string,
  { dispatcher, matchesCaller, onMissingRequest }: WaitOptions,
) {
  await onMissingRequest?.(sessions, name);
  if (matchesCaller)
    throw new Error(
      `Request ID ${JSON.stringify(name)} was not found in the selected scope.`,
    );
  if (dispatcher === null)
    throw new Error(
      `Request ID ${JSON.stringify(name)} was not found. Use --dispatcher ID or --mine to wait for registration.`,
    );
}

// Returns the wait result once the selection is done, or what it still waits for.
function hasLiveQuestion(session: { status: string }) {
  return (
    session.status === "running" &&
    "questionPending" in session &&
    session.questionPending === true
  );
}

function settle(
  { selected, unregistered }: SnapshotSelection,
  { any, dispatcher, untilQuestion }: WaitOptions,
): { result: WaitResult<SelectedSession> } | { pending: string } {
  const questions: SelectedSession[] = [];
  const finished: SelectedSession[] = [];
  const running: PendingRequest[] = [];
  for (const { session, request } of selected.values()) {
    if (untilQuestion && hasLiveQuestion(session)) questions.push(session);
    else if (matchesStatus(session, "finished")) finished.push(session);
    else running.push(request);
  }
  const pendingSessionIds = running.map((request) => request.sessionId);
  if (questions.length || (any && finished.length > 0))
    return {
      result: {
        sessions: [...finished, ...questions],
        pendingSessionIds,
        pendingRequestIds: unregistered,
        pendingRequests: running,
      },
    };
  if (!any && !unregistered.length && !running.length)
    return { result: { sessions: finished } };
  return {
    pending: [
      unregistered.length &&
        `request IDs ${unregistered.map((name) => JSON.stringify(name)).join(", ")} to register with dispatcher ${JSON.stringify(dispatcher)}`,
      running.length && `sessions ${pendingSessionIds.join(", ")} to finish`,
    ]
      .filter(Boolean)
      .join(" and "),
  };
}

function checkSingleResult(options: WaitOptions, selection: SnapshotSelection) {
  if (
    (options.resultFile || options.singleResult) &&
    selection.selected.size + selection.unregistered.length > 1
  )
    throw new Error("Use --result-dir with several sessions.");
}
export async function waitForSessions(
  options: WaitOptions,
): Promise<WaitResult> {
  const { exact = false, timeout, resultFile } = options;
  checkSelectors(options);
  const timeoutMs = parseWaitTimeout(timeout);
  const targetAliases = exact
    ? new Map<string, string>()
    : await sessionTargetAliases();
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
      const selection = await selectSnapshot(
        event.sessions,
        targetAliases,
        registered,
        options,
      );
      checkSingleResult(options, selection);
      const settled = settle(selection, options);
      if ("result" in settled) {
        result = settled.result;
        break;
      }
      pending = settled.pending;
    }
  } finally {
    clearTimeout(timer);
  }
  if (!result)
    throw new Error(
      `Timed out after ${timeoutMs} ms waiting for ${pending}. Check the selectors or increase --timeout-ms.`,
    );
  const sessions = await waitEntries(result.sessions, {
    resultDir: options.resultDir,
    resultFile,
    includeResult: options.includeResult ?? false,
    includeResponse: options.includeResponse ?? false,
    includeFinalResponse: options.includeFinalResponse ?? false,
  });
  if (!options.any) delete result.pendingRequests;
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
      const path = session.questionPending
        ? undefined
        : resultFile || paths?.[index];
      const text = await readWaitText(session, path, {
        includeResult,
        includeResponse,
        includeFinalResponse,
      });
      const file = path
        ? await writeResultFile(path, text, !!resultDir)
        : undefined;
      const { resultFileError, ...record } = publicSession(session);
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

function readWaitText(
  session: SelectedSession,
  path: string | undefined,
  {
    includeResult,
    includeResponse,
    includeFinalResponse,
  }: Pick<
    WaitOptions,
    "includeResult" | "includeResponse" | "includeFinalResponse"
  >,
) {
  const completedResult = includeResult && session.status === "completed";
  return readLatestTurnText(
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
}

type GroupClaim = Awaited<ReturnType<typeof loadGroup>>;
type GroupMember = ReturnType<typeof selectMembers>[number];

function selectGroup(
  claim: GroupClaim,
  records: SessionRecord[],
  aliases: Map<string, string>,
  options: WaitOptions,
) {
  const { latest } = conversationSnapshot(records, aliases);
  return selectMembers(claim, records, options.matchesCaller).map((s) => {
    if (!s || "registrationError" in s || options.exact) return s;
    const next = latest(
      s,
      (item) =>
        item.dispatcher === claim.dispatcher &&
        (options.matchesCaller?.(item) ?? true),
    );
    return next.id === s.id ? s : { ...next, followedFrom: s.id };
  });
}

async function groupResult(
  name: string,
  selected: (GroupMember | SelectedSession)[],
  unfinished: { id: string; label: string; requestId: string }[],
  options: WaitOptions,
) {
  const done = selected
    .filter((s) => s !== undefined)
    .filter(
      (s) =>
        isTerminal(s.status) || (options.untilQuestion && hasLiveQuestion(s)),
    );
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
          pendingRequests: unfinished.map(({ id, requestId, label }) => ({
            sessionId: id,
            requestId,
            label,
          })),
        }
      : {}),
  };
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
      const selected = selectGroup(claim, records, aliases, options);
      const unfinished = selected.flatMap((s, i) =>
        !s || !isTerminal(s.status)
          ? [
              {
                id: s && "id" in s ? s.id : claim.members[i].sessionId,
                label: claim.members[i].label,
                requestId: claim.members[i].requestId,
              },
            ]
          : [],
      );
      pending = unfinished.map((m) => m.label);
      if (
        !(
          options.untilQuestion && selected.some((s) => s && hasLiveQuestion(s))
        ) &&
        unfinished.length &&
        (!options.any || unfinished.length === selected.length)
      )
        continue;
      return groupResult(name, selected, unfinished, options);
    }
  } finally {
    clearTimeout(timer);
  }
  throw new Error(
    `Timed out after ${ms} ms waiting for group members ${pending.join(", ")}.`,
  );
}
