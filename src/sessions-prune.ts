import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  retireRequest,
  withRequestRecordLock,
} from "./dispatch/request-receipt.ts";
import { taubeHome } from "./home.ts";
import { permissionDescriptorName } from "./permission-channel.ts";
import { uuidPattern } from "./session-channel.ts";
import { withSessionLock } from "./session-lease.ts";
import { holdsSlot } from "./session-queue.ts";
import {
  currentOwner,
  deriveOrphan,
  isActive,
  ownerIsDead,
  ownerState,
  persistOrphan,
  type StoredSession,
  sessionRecordName,
  sessionsDirectory,
  sessionWorkerIsGone,
} from "./sessions.ts";
import { errorMessage } from "./shared/errors.ts";
import { readCallerEvents } from "./turn-history.ts";
import { neededByWorkflow, pruneWorkflows } from "./workflow-prune.ts";
import { ownsWorktree, withWorktreeLock } from "./worktree.ts";
import {
  active,
  type CleanupReport,
  pruneWorktree,
  usesPath,
} from "./worktree-prune.ts";

const day = 86_400_000;

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

type Directory = { path: string; dev: bigint; ino: bigint };

function storeDirectory(path: string): Directory | undefined {
  const parent = dirname(path);
  if (parent !== path && !storeDirectory(parent)) return;
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory())
      throw new Error(`Expected a directory without symlinks: ${path}`);
    return { path, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

class DirectoryChanged extends Error {}

// Node has no portable unlinkat. The standalone prune CLI uses the working
// directory as the directory handle. Verify it after chdir and use only
// relative names until the synchronous operation returns. A symlink swap
// cannot redirect an unlink, and no other JS callback runs with this cwd.
function inDirectory<T>(directory: Directory, operation: () => T): T {
  const previous = process.cwd();
  try {
    process.chdir(directory.path);
  } catch (error) {
    if (missing(error))
      throw new DirectoryChanged("Session store directory disappeared.");
    throw error;
  }
  try {
    const here = statSync(".", { bigint: true });
    if (
      here.dev !== directory.dev ||
      here.ino !== directory.ino ||
      realpathSync.native(".") !== directory.path
    )
      throw new DirectoryChanged("Session store directory changed.");
    return operation();
  } finally {
    process.chdir(previous);
  }
}

function releaseMarker(directory: Directory, name: string) {
  try {
    inDirectory(directory, () => unlinkSync(name));
  } catch (error) {
    // A moved store retains the marker for crash recovery.
    if (!(error instanceof DirectoryChanged)) throw error;
  }
}

// Announce before looking for peers. Two pruners cannot both pass this scan
// while their markers exist. Each removes only its own unique marker or one
// whose process is dead, so even concurrent crash recovery is safe.
const markerPattern = /^\.prune\.([A-Za-z0-9_-]+)\.(.+)$/;
async function withPruneLock<T>(directory: Directory, work: () => Promise<T>) {
  const owner = await currentOwner();
  // Publish identity and namespace atomically with the unique marker.
  // Keep the original marker format within the filesystem filename limit.
  // Cross-boot probes for these short-lived markers use the local journal.
  const { pid, identity: processIdentity, pidNamespace, timeNamespace } = owner;
  const identity = Buffer.from(
    JSON.stringify({
      pid,
      identity: processIdentity,
      pidNamespace,
      timeNamespace,
    }),
  ).toString("base64url");
  const name = `.prune.${identity}.${randomUUID()}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    inDirectory(directory, () => closeSync(openSync(name, "wx", 0o600)));
    try {
      if (!(await peerActive(directory, name))) return await work();
    } finally {
      releaseMarker(directory, name);
    }
    await delay(50 + Math.random() * 100);
  }
  throw new Error("Another session prune is active. Retry after it finishes.");
}

// Removes the markers of dead pruners and reports whether a live one remains.
async function peerActive(directory: Directory, name: string) {
  for (const other of inDirectory(directory, () => readdirSync("."))) {
    const match = markerPattern.exec(other);
    if (!match || !uuidPattern.test(match[2]) || other === name) continue;
    if ((await ownerState(markerOwner(match[1]))) !== "dead") return true;
    try {
      inDirectory(directory, () => {
        const stat = lstatSync(other);
        if (stat.isFile() && stat.size === 0) unlinkSync(other);
      });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return false;
}

function markerOwner(encoded: string): StoredSession["owner"] | undefined {
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    // A marker with unknown ownership must never be treated as abandoned.
    return undefined;
  }
}

function storedTime(value: unknown) {
  if (typeof value !== "string") return NaN;
  const time = Date.parse(value);
  // Accept Taube's UTC timestamps and whole-second UTC timestamps. Reject
  // ambiguous local dates and invalid calendar dates normalized by Date.parse.
  if (!Number.isFinite(time)) return NaN;
  const iso = new Date(time).toISOString();
  return value === iso || value === iso.replace(".000Z", "Z") ? time : NaN;
}

function readRecord(path: string): StoredSession | undefined {
  try {
    const file = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!fstatSync(file).isFile()) return;
      return JSON.parse(readFileSync(file, "utf8"));
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      missing(error) ||
      (error as NodeJS.ErrnoException).code === "ELOOP"
    )
      return;
    throw error;
  }
}

function nonempty(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

type SelectedRecord = { name: string; id: string; record: StoredSession };

function readEntry(
  entry: Dirent,
  claim: (id: string) => void,
): SelectedRecord | undefined {
  const { name } = entry;
  if (!name.endsWith(".json")) return;
  const stem = name.slice(0, -5).toLowerCase();
  const unnamed = uuidPattern.test(stem);
  if (unnamed) claim(stem);
  else if (!/^request-[\da-f]{64}\.json$/.test(name)) return;
  if (!entry.isFile()) return;
  const record = readRecord(name);
  if (!record) return;
  const { session } = record;
  if (typeof session?.id !== "string" || !uuidPattern.test(session.id)) return;
  // Named records identify their journal by UUID. Even a record outside the
  // selected scope can establish a conflicting claim on that transcript.
  const id = session.id.toLowerCase();
  if (!unnamed || id !== stem) claim(id);
  return { name, id, record };
}

function outOfScope(
  { name, id, record: { session } }: SelectedRecord,
  dispatcher: string | null,
) {
  return (
    session.id !== id ||
    (dispatcher !== null && dispatcher !== session.dispatcher) ||
    sessionRecordName(session) !== name
  );
}

// Caller-permission dispatches predate the recorded permission mode.
function callerPermissions({ session }: StoredSession) {
  return (
    session.permissionMode === "caller" || session.permissionMode === undefined
  );
}

function incomplete({ owner, session }: StoredSession) {
  return (
    !owner ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid < 1 ||
    !nonempty(session.target) ||
    !nonempty(session.cwd) ||
    !Number.isFinite(storedTime(session.startedAt)) ||
    (session.dispatcher !== null && !nonempty(session.dispatcher)) ||
    (session.requestId !== undefined && !nonempty(session.requestId))
  );
}

function select(dispatcher: string | null, permissions: boolean) {
  const records = new Map<string, { name: string; record: StoredSession }>();
  const permissionRecords = new Map<string, StoredSession>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  function claim(id: string) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  for (const entry of readdirSync(".", { withFileTypes: true })) {
    const selected = readEntry(entry, claim);
    if (!selected || outOfScope(selected, dispatcher)) continue;
    const { name, id, record } = selected;
    if (permissions && callerPermissions(record))
      permissionRecords.set(id, record);
    if (!incomplete(record)) records.set(id, { name, record });
  }
  for (const id of duplicates) {
    records.delete(id);
    permissionRecords.delete(id);
  }
  return { records, permissionRecords, seen };
}

async function removeStalePermission(
  directory: Directory,
  record: StoredSession,
) {
  const { id, caller, dispatcher } = record.session;
  if (!caller?.host || !caller.conversationId) return;
  const name = permissionDescriptorName(
    id,
    { host: caller.host, conversationId: caller.conversationId },
    dispatcher,
  );
  try {
    const descriptor = inDirectory(directory, () => {
      const stat = statSync(".");
      if (
        process.getuid &&
        (stat.uid !== process.getuid() || stat.mode & 0o077)
      )
        throw new Error("The permission channel directory must be private.");
      return lstatSync(name, { bigint: true });
    });
    if (!descriptor.isFile() || !(await sessionWorkerIsGone(record))) return;
    inDirectory(directory, () => {
      const current = lstatSync(name, { bigint: true });
      if (current.dev === descriptor.dev && current.ino === descriptor.ino)
        unlinkSync(name);
    });
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function removeJournal(id: string) {
  const name = `${id}.ndjson`;
  try {
    if (!lstatSync(name).isFile())
      throw new Error("Expected a regular turn journal.");
    unlinkSync(name);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

type PruneOptions = {
  olderThan?: string;
  maxBytes?: string;
  removeWorktree?: string;
  discardCommits?: boolean;
  dispatcher: string | null;
  apply: boolean;
};

type PruneResult = CleanupReport & {
  mode: string;
  selectedIds: string[];
  selectedCount: number;
  deletedCount: number;
  failedIds: string[];
  selectedRecordlessStoreIds?: string[];
  removedRecordlessStoreIds?: string[];
};

type PruneRun = {
  directory: Directory;
  options: PruneOptions;
  result: PruneResult;
  cutoff: number;
  leasesPath: string;
  turns: string;
};

const finishedStatuses = ["completed", "failed", "interrupted"];

// A timeout returns a derived view. Removal needs the persisted fence.
async function persistedRecord(
  directory: Directory,
  { name, record }: { name: string; record: StoredSession },
) {
  if (!isActive(record.session.status) || !(await deriveOrphan(record)))
    return record;
  await persistOrphan(join(directory.path, name), record.session.id);
  return inDirectory(directory, () => readRecord(name));
}

async function allRecords(directory: Directory, path: string) {
  const entries = inDirectory(directory, () => select(null, false).records);
  const relevant: StoredSession[] = [];
  for (const entry of entries.values()) {
    if (!(await usesPath(entry.record, path))) continue;
    const current = await persistedRecord(directory, entry);
    if (current) relevant.push(current);
  }
  return relevant;
}

async function pruneExplicit(
  { directory, options, result }: PruneRun,
  records: Map<string, { name: string; record: StoredSession }>,
) {
  const record = records.get(options.removeWorktree ?? "")?.record;
  if (!record?.session.worktree)
    throw new Error("No worktree for the selected session.");
  const tree = record.session.worktree;
  await pruneWorktree(
    tree,
    record.session.id,
    {
      apply: options.apply,
      explicit: true,
      discard: options.discardCommits,
    },
    result,
    () => allRecords(directory, tree.path),
  );
  return result;
}

function expired(session: StoredSession["session"], cutoff: number) {
  const finished = storedTime(session.finishedAt);
  return (
    finishedStatuses.includes(session.status) &&
    Number.isSafeInteger(session.exitCode) &&
    storedTime(session.startedAt) <= finished &&
    finished < cutoff
  );
}

function keepSession(
  result: PruneResult,
  sessionId: string,
  reason: "slot" | "worktree",
) {
  result.keptSessions ??= [];
  result.keptSessions.push({ sessionId, reason });
  return true;
}

async function ownerLostActive(
  record: StoredSession,
  session: StoredSession["session"],
) {
  return (
    session.failure?.code === "owner_lost" &&
    (await active({ ...record, session }))
  );
}

async function retainsWorktree(directory: Directory, record: StoredSession) {
  const all = inDirectory(directory, () => select(null, false).records);
  for (const { record: peer } of all.values()) {
    const other = peer.session.worktree;
    if (
      other &&
      (await usesPath(record, other.path)) &&
      (await withWorktreeLock(other.path, () => ownsWorktree(other)))
    )
      return true;
  }
  return false;
}

// Returns whether an expired session stays because something still uses it.
async function keptSession(
  { directory, options, result }: PruneRun,
  id: string,
  record: StoredSession,
  session: StoredSession["session"],
) {
  if (await holdsSlot(id)) return keepSession(result, id, "slot");
  const tree = session.worktree;
  if (
    tree &&
    (await pruneWorktree(
      tree,
      id,
      { apply: options.apply, explicit: false },
      result,
      () => allRecords(directory, tree.path),
    ))
  ) {
    if (await ownerLostActive(record, session))
      keepSession(result, id, "worktree");
    return true;
  }
  if (
    (await ownerLostActive(record, session)) &&
    (await retainsWorktree(directory, record))
  )
    return keepSession(result, id, "worktree");
  return false;
}

async function selectCandidates(
  run: PruneRun,
  records: Map<string, { name: string; record: StoredSession }>,
) {
  const candidates = new Map<string, string>();
  for (const [id, { name, record }] of records) {
    let session = record.session;
    if (isActive(session.status) && (await deriveOrphan(record))) {
      const current = await persistOrphan(join(run.directory.path, name), id);
      if (!current) continue;
      session = current;
    }
    if (!expired(session, run.cutoff)) continue;
    if (await keptSession(run, id, record, session)) continue;
    if (await neededByWorkflow(session)) continue;
    candidates.set(id, name);
  }
  return candidates;
}

async function removePermissions(
  permissions: Directory,
  permissionRecords: Map<string, StoredSession>,
  candidates: Map<string, string>,
  result: PruneResult,
) {
  for (const [id, record] of permissionRecords) {
    try {
      await removeStalePermission(permissions, record);
    } catch (error) {
      candidates.delete(id);
      result.failedIds.push(id);
      console.error(
        `taube: could not prune permission channel for ${id}: ${errorMessage(error)}`,
      );
    }
  }
}

function inStore(path: string, operation: (directory: Directory) => void) {
  const store = storeDirectory(path);
  if (store) inDirectory(store, () => operation(store));
}

function removeRegular(name: string) {
  try {
    if (!lstatSync(name).isFile())
      throw new Error(`Unexpected managed file: ${name}`);
    unlinkSync(name);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function pruneManagedFiles(path: string, expected: RegExp, pinned?: Directory) {
  const directory = pinned ?? storeDirectory(path);
  if (!directory) return;
  inDirectory(directory, () => {
    const names = readdirSync(".");
    for (const name of names) {
      if (!expected.test(name))
        throw new Error(`Unexpected managed entry: ${join(path, name)}`);
      if (name !== "manifest.json") removeRegular(name);
    }
    // Keep ownership evidence until every payload is removed.
    if (names.includes("manifest.json")) removeRegular("manifest.json");
  });
  const parent = dirname(path);
  inStore(parent, () => {
    const name = path.slice(parent.length + 1);
    const remaining = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!remaining) return;
    if (remaining.dev !== directory.dev || remaining.ino !== directory.ino)
      throw new DirectoryChanged("Managed store directory changed.");
    removeEmptyStore(name);
  });
}

function pruneCallerStores(id: string) {
  const home = taubeHome();
  const path = join(home, "sessions", id);
  inStore(path, () => {
    pruneManagedFiles(
      join(path, "attachments"),
      /^[a-f0-9]{64}(?:\.[a-f0-9-]{36}\.tmp)?$/,
    );
    pruneManagedFiles(join(path, "submissions"), uuidPattern);
    if (readdirSync(".").length)
      throw new Error(`Unexpected managed session entries: ${path}`);
  });
  pruneManagedFiles(
    join(home, "attachments", id),
    /^[a-f0-9]{64}(?:\.[a-f0-9-]{36}\.tmp)?$/,
  );
  const submissions = join(home, "submissions", id);
  inStore(submissions, () => {
    for (const name of readdirSync(".")) {
      if (!uuidPattern.test(name))
        throw new Error(`Unexpected submission: ${name}`);
      pruneManagedFiles(
        join(submissions, name),
        /^(?:manifest\.json|[a-f0-9]{64})$/,
      );
    }
  });
  inStore(join(home, "submissions"), () => removeEmptyStore(id));
  inStore(join(home, "sessions"), () => removeEmptyStore(id));
  inStore(join(home, "briefs"), () => removeRegular(id));
  inStore(join(home, "questions"), () => removeRegular(`${id}.json`));
}

function removeEmptyStore(name: string) {
  try {
    rmdirSync(name);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function beforeCutoff(path: string, cutoff: number) {
  try {
    return lstatSync(path).mtimeMs < cutoff;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

function existsAt(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

function namedClaimUnknown() {
  return readdirSync(".", { withFileTypes: true }).some(
    (entry) =>
      /^request-[a-f0-9]{64}\.json$/.test(entry.name) &&
      (!entry.isFile() ||
        !uuidPattern.test(readRecord(entry.name)?.session?.id ?? "")),
  );
}

function maySweepRecordless(run: PruneRun, id: string) {
  const claimed = inDirectory(
    run.directory,
    () => namedClaimUnknown() || select(null, false).seen.has(id),
  );
  if (
    claimed ||
    existsAt(join(run.leasesPath, id)) ||
    existsAt(join(run.turns, `${id}.ndjson`))
  )
    return false;
  // A retained workflow may still reference a session whose record is absent.
  // Until those references are indexed, retain recordless stores in that home.
  const workflows = storeDirectory(join(taubeHome(), "workflows"));
  return (
    !workflows ||
    inDirectory(
      workflows,
      () =>
        !readdirSync(".", { withFileTypes: true }).some(
          (entry) => entry.isDirectory() || entry.isSymbolicLink(),
        ),
    )
  );
}

const recordlessRoots = [
  "attachments",
  "submissions",
  "briefs",
  "questions",
  "sessions",
];
type StoreAge = { identity: string; mtime: number };

function scanRecordlessRoot(
  root: string,
  candidates: Map<string, Record<string, StoreAge>>,
) {
  for (const name of readdirSync(".")) {
    const id =
      root === "questions" && name.endsWith(".json") ? name.slice(0, -5) : name;
    if (!uuidPattern.test(id)) continue;
    const stat = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!stat) continue;
    const stores = candidates.get(id) ?? {};
    stores[root] = {
      identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
      mtime: Number(stat.mtimeNs) / 1e6,
    };
    candidates.set(id, stores);
  }
}

function recordlessStores() {
  const candidates = new Map<string, Record<string, StoreAge>>();
  for (const root of recordlessRoots)
    inStore(join(taubeHome(), root), () =>
      scanRecordlessRoot(root, candidates),
    );
  return candidates;
}

function recordlessMarker(id: string) {
  return `.caller-prune.${id}.json`;
}

function priorStoreAges(run: PruneRun, id: string) {
  return inDirectory(run.directory, () => {
    const name = recordlessMarker(id);
    const stat = lstatSync(name, { throwIfNoEntry: false });
    if (
      !stat?.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 4096 ||
      stat.mode & 0o077 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      return;
    return readRecord(name) as unknown as Record<string, StoreAge> | undefined;
  });
}

function eligibleStoreAges(
  run: PruneRun,
  id: string,
  stores: Record<string, StoreAge>,
) {
  const prior = priorStoreAges(run, id);
  const ages: Record<string, StoreAge> = {};
  for (const [root, current] of Object.entries(stores)) {
    const previous = prior?.[root];
    const effective =
      previous?.identity === current.identity &&
      typeof previous.mtime === "number"
        ? Math.min(current.mtime, previous.mtime)
        : current.mtime;
    if (!(effective < run.cutoff)) return;
    ages[root] = { ...current, mtime: effective };
  }
  return ages;
}

function oldRecordlessStores(run: PruneRun) {
  if (run.options.dispatcher !== null) return [];
  return [...recordlessStores()]
    .filter(
      ([id, stores]) =>
        eligibleStoreAges(run, id, stores) && maySweepRecordless(run, id),
    )
    .map(([id]) => id)
    .sort();
}

function saveStoreAges(
  run: PruneRun,
  id: string,
  ages: Record<string, StoreAge>,
) {
  const prior = priorStoreAges(run, id);
  if (
    prior &&
    Object.entries(ages).every(
      ([root, age]) =>
        prior[root]?.identity === age.identity &&
        prior[root]?.mtime === age.mtime,
    )
  )
    return;
  inDirectory(run.directory, () => {
    const path = recordlessMarker(id);
    if (existsAt(path) && !prior)
      throw new Error("Unverified recordless prune marker.");
    const temporary = `${path}.${randomUUID()}.tmp`;
    const file = openSync(temporary, "wx", 0o600);
    try {
      try {
        writeFileSync(file, JSON.stringify(ages));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, path);
      if (process.platform !== "win32") {
        const directory = openSync(".", constants.O_RDONLY);
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
    } finally {
      removeRegular(temporary);
    }
  });
}

async function sweepRecordless(run: PruneRun, ids: string[]) {
  for (const id of ids) {
    try {
      await withSessionLock(id, async () => {
        if ((await holdsSlot(id)) || !maySweepRecordless(run, id)) return;
        const stores = recordlessStores().get(id);
        const ages = stores && eligibleStoreAges(run, id, stores);
        if (!ages) return;
        saveStoreAges(run, id, ages);
        pruneCallerStores(id);
        inDirectory(run.directory, () => removeRegular(recordlessMarker(id)));
        run.result.removedRecordlessStoreIds ??= [];
        run.result.removedRecordlessStoreIds.push(id);
      });
    } catch (error) {
      run.result.failedIds.push(id);
      console.error(
        `taube: could not prune recordless store ${id}: ${errorMessage(error)}`,
      );
    }
  }
}

async function sweepSubmission(
  folder: string,
  sessionId: string,
  settled: Set<string>,
) {
  const submission = storeDirectory(folder);
  if (!submission) return;
  const manifest = inDirectory(submission, () =>
    readRecord("manifest.json"),
  ) as unknown as
    | {
        sessionId?: string;
        questionId?: string;
        owner?: StoredSession["owner"];
      }
    | undefined;
  if (
    manifest?.sessionId !== sessionId ||
    !manifest.questionId ||
    !settled.has(manifest.questionId) ||
    !(await ownerIsDead(manifest.owner))
  )
    return;
  pruneManagedFiles(folder, /^(?:manifest\.json|[a-f0-9]{64})$/, submission);
}

async function settledSubmissionQuestions(session: StoredSession["session"]) {
  const settled = new Set(
    session.questions?.flatMap(({ question, answer }) =>
      answer ? [question.id] : [],
    ),
  );
  if (session.eventWatermark) {
    for (const event of await readCallerEvents(
      session.id,
      session.eventWatermark,
    ))
      if (event.type === "question_closed") settled.add(event.questionId);
  }
  return settled;
}

async function sweepSettledSubmissions(
  run: PruneRun,
  records: Map<string, { name: string; record: StoredSession }>,
) {
  for (const [id, { name }] of records) {
    if (!existsAt(join(taubeHome(), "submissions", id))) continue;
    try {
      await withSessionLock(id, async () => {
        const session = inDirectory(run.directory, () =>
          readRecord(name),
        )?.session;
        if (session?.id !== id) return;
        const path = join(taubeHome(), "submissions", id);
        const dir = storeDirectory(path);
        if (!dir) return;
        const stale = inDirectory(dir, () =>
          readdirSync(".", { withFileTypes: true })
            .filter(
              (entry) =>
                uuidPattern.test(entry.name) &&
                (beforeCutoff(entry.name, run.cutoff) ||
                  (entry.isDirectory() &&
                    beforeCutoff(
                      join(entry.name, "manifest.json"),
                      run.cutoff,
                    ))),
            )
            .map(({ name }) => name),
        );
        if (!stale.length) return;
        const settled = await settledSubmissionQuestions(session);
        for (const entry of stale)
          await sweepSubmission(join(path, entry), id, settled);
      });
    } catch (error) {
      run.result.failedIds.push(id);
      console.error(
        `taube: could not clean submissions for ${id}: ${errorMessage(error)}`,
      );
    }
  }
}

async function deleteSession(
  { directory, leasesPath, turns }: PruneRun,
  id: string,
  name: string,
) {
  const current = inDirectory(directory, () => readRecord(name));
  if (
    current?.session.id !== id ||
    (await holdsSlot(id)) ||
    (await neededByWorkflow(current.session)) ||
    !finishedStatuses.includes(current.session.status)
  )
    return false;
  const remove = async () => {
    pruneCallerStores(id);
    inStore(join(taubeHome(), "worktree-changes"), () => removeJournal(id));
    inStore(join(taubeHome(), "setup-logs"), () => {
      try {
        unlinkSync(`${id}.log`);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    });
    inStore(turns, () => removeJournal(id));
    inStore(leasesPath, () => {
      try {
        unlinkSync(id);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    });
    inDirectory(directory, () => unlinkSync(name));
    return true;
  };
  return name.startsWith("request-")
    ? retireRequest(name, id, !!current.replayBound, remove)
    : remove();
}

async function deleteCandidate(run: PruneRun, id: string, name: string) {
  try {
    const remove = () =>
      withSessionLock(id, () => deleteSession(run, id, name));
    const deleted = name.startsWith("request-")
      ? await withRequestRecordLock(name, remove)
      : await remove();
    if (deleted) {
      inStore(run.leasesPath, () => unlinkSync(`${id}.lock`));
      run.result.deletedCount++;
    }
  } catch (error) {
    run.result.failedIds.push(id);
    console.error(`taube: could not prune ${id}: ${errorMessage(error)}`);
  }
}

async function runPrune(run: PruneRun) {
  const { directory, options, result } = run;
  storeDirectory(run.leasesPath);
  const permissions = options.apply
    ? storeDirectory(join(taubeHome(), "permissions"))
    : undefined;
  const { records, permissionRecords } = inDirectory(directory, () =>
    select(options.dispatcher, !!permissions),
  );
  if (options.removeWorktree !== undefined) return pruneExplicit(run, records);
  const candidates = await selectCandidates(run, records);
  result.selectedIds = [...candidates.keys()].sort();
  result.selectedCount = result.selectedIds.length;
  const recordless = oldRecordlessStores(run);
  if (recordless.length) result.selectedRecordlessStoreIds = recordless;
  if (!options.apply) return result;
  await sweepRecordless(run, recordless);
  await sweepSettledSubmissions(run, records);
  if (permissions)
    await removePermissions(permissions, permissionRecords, candidates, result);
  for (const [id, name] of candidates) await deleteCandidate(run, id, name);
  return result;
}

function selectionBounds(options: PruneOptions) {
  const days =
    options.olderThan && /^([1-9]\d*)d$/.exec(options.olderThan)?.[1];
  const age = Number(days) * day;
  const explicit = options.removeWorktree !== undefined;
  if (options.discardCommits && !explicit)
    throw new Error("--discard-commits requires --remove-worktree.");
  if (
    ((!explicit && options.maxBytes === undefined) ||
      options.olderThan !== undefined) &&
    (!days || !Number.isSafeInteger(age))
  )
    throw new Error(
      "--older-than requires a positive whole number of days, for example 30d.",
    );
  const maxBytes =
    options.maxBytes === undefined ? Infinity : Number(options.maxBytes);
  if (
    options.maxBytes !== undefined &&
    (explicit ||
      !/^\d+$/.test(options.maxBytes) ||
      !Number.isSafeInteger(maxBytes))
  )
    throw Error(
      "--max-bytes requires a nonnegative byte count for workflow selection.",
    );
  const cutoff = days ? Date.now() - age : -Infinity;
  return { cutoff, maxBytes, explicit, days };
}

export async function pruneSessions(options: PruneOptions) {
  const { cutoff, maxBytes, explicit, days } = selectionBounds(options);
  const turns = join(taubeHome(), "turns");
  const result: PruneResult = {
    mode: options.apply ? "applied" : "preview",
    selectedIds: [] as string[],
    selectedCount: 0,
    deletedCount: 0,
    failedIds: [] as string[],
  };
  const leasesPath = join(taubeHome(), "leases");
  const directory = storeDirectory(sessionsDirectory());
  if (!directory && explicit)
    throw new Error("No worktree for the selected session.");
  if (!explicit) await pruneWorkflows(options, cutoff, maxBytes, result);
  if (!directory || (!days && !explicit)) return result;
  const run = { directory, options, result, cutoff, leasesPath, turns };
  return options.apply
    ? withPruneLock(directory, () => runPrune(run))
    : runPrune(run);
}
