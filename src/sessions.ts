import { createHash, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { SessionLauncher } from "./adapter.ts";
import {
  type Caller,
  type CallerIdentity,
  type ResolvedCaller,
  unknownCaller,
} from "./caller.ts";
import { taubeHome } from "./home.ts";
import { linuxHostId, recordedLocalBoot } from "./linux-boot.ts";
import type { DispatchFailure, PermissionMode } from "./permission.ts";

type FinishedStatus = "completed" | "failed" | "interrupted";

// Node's VT stripper can leave OSC payloads that contain spaces.
// biome-ignore lint/suspicious/noControlCharactersInRegex: Match OSC and its BEL or ST terminators.
const oscSequence = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\x9d]*(?:\x07|\x1b\\|\x9c)/gu;

type SelectionValues = { model: string | null; effort: string | null };
export type SelectionConfigIds = { model?: string; effort?: string };
export type Selection = {
  confirmedAt?: string;
  requested: SelectionValues;
  confirmed: SelectionValues;
};

type ContextWindow = { used: number; size: number };

export function initialSelection({
  model = null,
  effort = null,
}: Partial<SelectionValues> = {}): Selection {
  return {
    requested: { model, effort },
    confirmed: { model: null, effort: null },
  };
}

type DispatcherLocation = {
  dispatcherCwd: string;
  dispatcherProject: string;
};

export type DispatchProvenance = DispatcherLocation & {
  caller: ResolvedCaller;
};

export interface SessionRecord extends Partial<DispatcherLocation> {
  caller?: Caller | (CallerIdentity & { source?: undefined }) | null;
  id: string;
  requestId?: string;
  requestIdScope?: "caller-project";
  resumedFromSessionId?: string;
  permissionMode?: PermissionMode;
  allowances?: string[];
  permissionPending?: true;
  acpSessionId: string | null;
  selection: Selection;
  selectionConfigIds?: SelectionConfigIds;
  restoreFailed?: true;
  contextWindow?: ContextWindow;
  reportedModel?: string;
  target: string;
  targetId?: string;
  launcher?: SessionLauncher;
  cwd: string;
  dispatcher: string | null;
  status: "running" | FinishedStatus;
  timing?: {
    firstOutputAt: string | null;
    permissionWaitMs: number;
    queueWaitMs: number;
  };
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  error?: string | null;
  failure?: DispatchFailure;
}

type Owner = {
  pid: number;
  identity: string | null;
  hostId?: string;
  pidNamespace?: string;
  timeNamespace?: string;
};
export type StoredSession = { owner?: Owner; session: SessionRecord };

export function sessionsDirectory() {
  return join(taubeHome(), "sessions");
}

type SessionRecordKey = Pick<
  SessionRecord,
  "id" | "dispatcher" | "requestId" | "requestIdScope" | "dispatcherProject"
> & {
  caller?: { host: string | null; conversationId: string | null } | null;
};

export function sessionRecordName({
  id,
  dispatcher,
  requestId,
  requestIdScope,
  caller,
  dispatcherProject,
}: SessionRecordKey) {
  const identity =
    requestIdScope === "caller-project"
      ? [
          "caller-project",
          caller?.host,
          caller?.conversationId,
          dispatcherProject,
          requestId,
        ]
      : [dispatcher, requestId];
  const basename =
    requestId === undefined
      ? id
      : `request-${createHash("sha256")
          .update(JSON.stringify(identity))
          .digest("hex")}`;
  return `${basename}.json`;
}

export function sessionRecordPath(session: SessionRecordKey) {
  return join(sessionsDirectory(), sessionRecordName(session));
}

export function matchesAliasScope(
  entry: SessionRecord,
  provenance: DispatchProvenance,
) {
  return (
    entry.caller?.host === provenance.caller.host &&
    entry.caller.conversationId === provenance.caller.conversationId &&
    entry.dispatcherProject === provenance.dispatcherProject
  );
}

export function findSessionByRequestId(
  sessions: SessionRecord[],
  requestId: string,
  dispatcher: string | null,
): SessionRecord | undefined {
  const matches = sessions.filter(
    (session) =>
      session.requestId === requestId &&
      session.requestIdScope !== "caller-project" &&
      (dispatcher === null || session.dispatcher === dispatcher),
  );
  if (matches.length > 1)
    throw new Error(
      `Request ID ${requestId} is ambiguous in the selected scope. Select a dispatcher with --dispatcher ID.`,
    );
  return matches[0];
}

export function matchesStatus(session: SessionRecord, status?: string) {
  return (
    status === undefined ||
    (status === "finished"
      ? session.status !== "running"
      : session.status === status)
  );
}

async function linuxProcessView() {
  if (process.platform !== "linux") return;
  try {
    const [boot, pidNamespace, timeNamespace, status] = await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readlink("/proc/self/ns/pid"),
      readlink("/proc/self/ns/time").catch(() => undefined),
      readFile("/proc/self/status", "utf8"),
    ]);
    // An inherited procfs can index processes by an ancestor namespace's PIDs.
    // NSpid lists every PID from the procfs mount's namespace down to ours.
    const pids = /^NSpid:(.*)$/m.exec(status)?.[1]?.trim();
    if (pids === String(process.pid) && boot.trim() && pidNamespace)
      return { boot: boot.trim(), pidNamespace, timeNamespace };
  } catch {
    // The sandbox can hide any of these files.
  }
}

async function linuxProcessStat(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  // The comm field can contain spaces and parentheses. The suffix starts at field 3.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (/^\d+$/.test(fields[19]))
    return {
      start: fields[19],
      zombie: fields[0] === "Z" || fields[0] === "X",
    };
}

export async function currentOwner(): Promise<Owner> {
  const pid = process.pid;
  const view = await linuxProcessView();
  if (view) {
    const stat = await linuxProcessStat(pid).catch(() => undefined);
    if (stat)
      return {
        pid,
        identity: `${view.boot}:${stat.start}`,
        hostId: await linuxHostId(),
        pidNamespace: view.pidNamespace,
        timeNamespace: view.timeNamespace,
      };
  }
  return { pid, identity: null };
}

export async function ownerIsDead(owner: Owner | undefined) {
  if (
    !owner?.pidNamespace ||
    typeof owner.identity !== "string" ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0
  )
    return false;
  const identity = /^([^:]+):(\d+)$/.exec(owner.identity);
  if (!identity) return false;
  const [, boot, start] = identity;
  const view = await linuxProcessView();
  if (!view) return false;
  if (boot !== view.boot) {
    return owner.hostId
      ? owner.hostId === (await linuxHostId())
      : recordedLocalBoot(boot, view.boot);
  }
  if (owner.pidNamespace !== view.pidNamespace) return false;
  try {
    const stat = await linuxProcessStat(owner.pid);
    // Start times in /proc are relative to the reader's time namespace.
    return (
      !!stat &&
      (stat.zombie ||
        (!!owner.timeNamespace &&
          owner.timeNamespace === view.timeNamespace &&
          start !== stat.start))
    );
  } catch (error) {
    // A hidden procfs entry alone does not establish that the PID is gone.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
    return false;
  }
}

async function save(path: string, value: StoredSession, publish = rename) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), {
      mode: 0o600,
      flag: "wx",
    });
    await publish(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function startSession(
  target: string,
  cwd: string,
  dispatcher: string | null,
  id: string = randomUUID(),
  {
    targetId,
    launcher,
    requestId,
    requestIdScope,
    resumedFromSessionId,
    permissionMode = "deny",
    allowances = [],
    selection = initialSelection(),
    caller = unknownCaller,
    dispatcherCwd,
    dispatcherProject,
  }: Partial<DispatcherLocation> & {
    caller?: Caller;
    targetId?: string;
    launcher?: SessionLauncher;
    requestId?: string;
    requestIdScope?: SessionRecord["requestIdScope"];
    resumedFromSessionId?: string;
    permissionMode?: PermissionMode;
    allowances?: string[];
    selection?: Selection;
  } = {},
) {
  const directory = sessionsDirectory();
  await mkdir(directory, { mode: 0o700, recursive: true });
  // The named record itself is the claim. A crash before link leaves only an
  // ignored temporary file. After link, even an interrupted owner has history.
  if (
    requestIdScope === "caller-project" &&
    (!requestId || caller.source === "unknown" || !dispatcherProject)
  )
    throw new Error("An alias requires a caller conversation and project.");
  const owner = await currentOwner();
  const initialTiming = {
    firstOutputAt: null,
    permissionWaitMs: 0,
    queueWaitMs: 0,
  };
  let session: SessionRecord = {
    id,
    requestId,
    requestIdScope,
    resumedFromSessionId,
    permissionMode,
    allowances,
    acpSessionId: null,
    selection,
    target,
    targetId,
    launcher,
    cwd,
    dispatcher,
    caller,
    dispatcherCwd,
    dispatcherProject,
    status: "running",
    timing: initialTiming,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
  };
  const path = sessionRecordPath(session);
  try {
    await save(
      path,
      { session, owner },
      requestId === undefined ? rename : link,
    );
  } catch (error) {
    if (
      requestId !== undefined &&
      (error as NodeJS.ErrnoException).code === "EEXIST"
    )
      throw new Error(
        requestIdScope === "caller-project"
          ? `Alias ${requestId} already exists for this caller and project.`
          : `Request ID ${requestId} already exists for this dispatcher.`,
      );
    throw error;
  }
  let pending = Promise.resolve();
  function update(changes: Partial<SessionRecord>) {
    session = { ...session, ...changes };
    const snapshot = { owner, session };
    const write = pending.then(() => save(path, snapshot));
    pending = write.catch(() => {});
    return write;
  }
  function confirmedAt(
    values: SelectionValues,
    source?: Selection,
    at = new Date().toISOString(),
  ) {
    return source?.confirmedAt &&
      source.confirmed.model === values.model &&
      source.confirmed.effort === values.effort
      ? source.confirmedAt
      : at;
  }
  return {
    id,
    restoringSelection: false,
    get times() {
      const { startedAt, finishedAt, timing } = session;
      return { startedAt, finishedAt, timing };
    },
    updateTiming(change: Partial<NonNullable<SessionRecord["timing"]>>) {
      return update({
        timing: {
          ...(session.timing ?? initialTiming),
          ...change,
        },
      });
    },
    get acpSessionId() {
      return session.acpSessionId;
    },
    get selection() {
      return session.selection;
    },
    attach: (
      acpSessionId: string,
      confirmed = session.selection.confirmed,
      selectionConfigIds?: SelectionConfigIds,
      restoring = false,
      source?: Selection,
    ) =>
      update({
        acpSessionId,
        selectionConfigIds,
        selection: {
          ...session.selection,
          confirmed,
          confirmedAt: restoring
            ? undefined
            : confirmedAt(confirmed, source ?? session.selection),
        },
        // A killed process cannot write its terminal record, so the running
        // record already marks a restore whose goal is not yet confirmed.
        restoreFailed: restoring || undefined,
      }),
    restored: (source?: Selection) =>
      update({
        restoreFailed: undefined,
        selection: {
          ...session.selection,
          confirmedAt: confirmedAt(session.selection.confirmed, source),
        },
      }),
    confirm: (
      confirmed: SelectionValues,
      selectionConfigIds?: SelectionConfigIds,
      at?: string,
    ) =>
      update({
        selectionConfigIds,
        selection: {
          ...session.selection,
          confirmed,
          confirmedAt: session.restoreFailed
            ? undefined
            : confirmedAt(confirmed, session.selection, at),
        },
      }),
    setPermissionPending(pending: boolean) {
      const permissionPending = pending ? true : undefined;
      if (
        session.status === "running" &&
        session.permissionPending !== permissionPending
      )
        return update({ permissionPending });
    },
    reportContextWindow({ used, size }: ContextWindow) {
      if (
        session.status !== "running" ||
        !Number.isSafeInteger(used) ||
        used < 0 ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        (session.contextWindow?.used === used &&
          session.contextWindow.size === size)
      )
        return;
      return update({ contextWindow: { used, size } });
    },
    finish: (
      status: FinishedStatus,
      exitCode: number,
      {
        error,
        ...details
      }: Pick<
        SessionRecord,
        "reportedModel" | "failure" | "error" | "restoreFailed"
      > = {},
    ) => {
      const message =
        status === "completed" || error == null
          ? undefined
          : shortenError(
              stripVTControlCharacters(error.replace(oscSequence, ""))
                .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
                .trim(),
            ).toWellFormed() || `Dispatch ${status}.`;
      return update({
        status,
        exitCode,
        ...details,
        error: message,
        permissionPending: undefined,
        finishedAt: new Date().toISOString(),
      });
    },
  };
}

const errorLimit = 1024;
const errorGap = " … ";

// Adapters often put the useful detail last, so a long error keeps both ends.
function shortenError(text: string): string {
  if (text.length <= errorLimit) return text;
  const head = Math.ceil((errorLimit - errorGap.length) / 2);
  const tail = errorLimit - errorGap.length - head;
  return (
    text.slice(0, head).trimEnd() + errorGap + text.slice(-tail).trimStart()
  );
}

export async function readCurrentSession(path: string): Promise<SessionRecord> {
  let contents = await readFile(path, "utf8");
  while (true) {
    const { session, owner }: StoredSession = JSON.parse(contents);
    session.selection ??= initialSelection();
    if (session.status !== "running" || !(await ownerIsDead(owner)))
      return session;
    // The worker may have published its terminal record and exited during the probe.
    const latest = await readFile(path, "utf8");
    if (latest === contents)
      return {
        ...session,
        status: "interrupted",
        permissionPending: undefined,
      };
    contents = latest;
  }
}

export function sessionWorkerIsGone({ session, owner }: StoredSession) {
  return session.status === "completed" ||
    session.status === "failed" ||
    session.status === "interrupted"
    ? true
    : ownerIsDead(owner);
}

export async function permissionWorkerIsGone(
  id: string,
  caller: CallerIdentity,
  dispatcher: string | null,
) {
  const directory = sessionsDirectory();
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    const { name } = entry;
    if (
      !entry.isFile() ||
      (name !== `${id}.json` && !/^request-[\da-f]{64}\.json$/.test(name))
    )
      continue;
    try {
      const record: StoredSession = JSON.parse(
        await readFile(join(directory, name), "utf8"),
      );
      const session = record?.session;
      if (
        session?.id === id &&
        session.caller?.host === caller.host &&
        session.caller.conversationId === caller.conversationId &&
        session.dispatcher === dispatcher &&
        sessionRecordName(session) === name
      )
        return await sessionWorkerIsGone(record);
    } catch {
      // Missing or unreadable records cannot establish that the worker is gone.
    }
  }
  return false;
}

export async function listSessions(): Promise<SessionRecord[]> {
  const directory = sessionsDirectory();
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: SessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    try {
      sessions.push(await readCurrentSession(path));
    } catch (error) {
      // A concurrent prune can remove a terminal record after readdir.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return sessions.sort(
    (a, b) =>
      b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id),
  );
}
