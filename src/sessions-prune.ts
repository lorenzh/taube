import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { taubeHome } from "./home.ts";
import { permissionDescriptorName } from "./permission-channel.ts";
import { uuidPattern } from "./session-channel.ts";
import { withSessionLock } from "./session-lease.ts";
import { holdsSlot } from "./session-queue.ts";
import {
  currentOwner,
  deriveOrphan,
  isActive,
  ownerState,
  persistOrphan,
  type StoredSession,
  sessionRecordName,
  sessionsDirectory,
  sessionWorkerIsGone,
} from "./sessions.ts";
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
      let busy = false;
      for (const other of inDirectory(directory, () => readdirSync("."))) {
        const match = markerPattern.exec(other);
        if (!match || !uuidPattern.test(match[2]) || other === name) continue;
        let peer: StoredSession["owner"];
        try {
          peer = JSON.parse(
            Buffer.from(match[1], "base64url").toString("utf8"),
          );
        } catch {
          // A marker with unknown ownership must never be treated as abandoned.
        }
        if ((await ownerState(peer)) !== "dead") {
          busy = true;
          break;
        }
        try {
          inDirectory(directory, () => {
            const stat = lstatSync(other);
            if (stat.isFile() && stat.size === 0) unlinkSync(other);
          });
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      if (!busy) return await work();
    } finally {
      releaseMarker(directory, name);
    }
    await delay(50 + Math.random() * 100);
  }
  throw new Error("Another session prune is active. Retry after it finishes.");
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
    const { name } = entry;
    if (!name.endsWith(".json")) continue;
    const stem = name.slice(0, -5).toLowerCase();
    const unnamed = uuidPattern.test(stem);
    if (unnamed) claim(stem);
    else if (!/^request-[\da-f]{64}\.json$/.test(name)) continue;
    if (!entry.isFile()) continue;
    const record = readRecord(name);
    if (!record) continue;
    const { session } = record;
    if (typeof session?.id !== "string" || !uuidPattern.test(session.id))
      continue;
    // Named records identify their journal by UUID. Even a record outside the
    // selected scope can establish a conflicting claim on that transcript.
    const id = session.id.toLowerCase();
    if (!unnamed || id !== stem) claim(id);
    if (
      session.id !== id ||
      (dispatcher !== null && dispatcher !== session.dispatcher) ||
      sessionRecordName(session) !== name
    )
      continue;
    // Caller-permission dispatches predate the recorded permission mode.
    if (
      permissions &&
      (session.permissionMode === "caller" ||
        session.permissionMode === undefined)
    )
      permissionRecords.set(id, record);
    if (
      !record.owner ||
      !Number.isSafeInteger(record.owner.pid) ||
      record.owner.pid < 1 ||
      !nonempty(session.target) ||
      !nonempty(session.cwd) ||
      !Number.isFinite(storedTime(session.startedAt)) ||
      (session.dispatcher !== null && !nonempty(session.dispatcher)) ||
      (session.requestId !== undefined && !nonempty(session.requestId))
    )
      continue;
    records.set(id, { name, record });
  }
  for (const id of duplicates) {
    records.delete(id);
    permissionRecords.delete(id);
  }
  return { records, permissionRecords };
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

export async function pruneSessions(options: {
  olderThan?: string;
  removeWorktree?: string;
  discardCommits?: boolean;
  dispatcher: string | null;
  apply: boolean;
}) {
  const days =
    options.olderThan && /^([1-9]\d*)d$/.exec(options.olderThan)?.[1];
  const age = Number(days) * day;
  const explicit = options.removeWorktree !== undefined;
  if (options.discardCommits && !explicit)
    throw new Error("--discard-commits requires --remove-worktree.");
  if (
    (!explicit || options.olderThan !== undefined) &&
    (!days || !Number.isSafeInteger(age))
  )
    throw new Error(
      "--older-than requires a positive whole number of days, for example 30d.",
    );
  const cutoff = Date.now() - age;
  const turns = join(taubeHome(), "turns");
  const result: CleanupReport & {
    mode: string;
    selectedIds: string[];
    selectedCount: number;
    deletedCount: number;
    failedIds: string[];
  } = {
    mode: options.apply ? "applied" : "preview",
    selectedIds: [] as string[],
    selectedCount: 0,
    deletedCount: 0,
    failedIds: [] as string[],
  };
  async function run(directory: Directory) {
    const leasesPath = join(taubeHome(), "leases");
    storeDirectory(leasesPath);
    const permissions = options.apply
      ? storeDirectory(join(taubeHome(), "permissions"))
      : undefined;
    const { records, permissionRecords } = inDirectory(directory, () =>
      select(options.dispatcher, !!permissions),
    );
    async function allRecords(path: string) {
      const entries = inDirectory(directory, () => select(null, false).records);
      const relevant: StoredSession[] = [];
      for (const { record, name } of entries.values()) {
        if (!usesPath(record, path)) continue;
        if (isActive(record.session.status) && (await deriveOrphan(record))) {
          await persistOrphan(join(directory.path, name), record.session.id);
          // A timeout returns a derived view. Removal needs the persisted fence.
          const current = inDirectory(directory, () => readRecord(name));
          if (current) relevant.push(current);
        } else relevant.push(record);
      }
      return relevant;
    }
    if (explicit) {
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
        () => allRecords(tree.path),
      );
      return result;
    }
    const candidates = new Map<string, string>();
    for (const [id, { name, record }] of records) {
      let session = record.session;
      if (isActive(session.status) && (await deriveOrphan(record))) {
        const current = await persistOrphan(join(directory.path, name), id);
        if (!current) continue;
        session = current;
      }
      const finished = storedTime(session.finishedAt);
      if (
        ["completed", "failed", "interrupted"].includes(session.status) &&
        Number.isSafeInteger(session.exitCode) &&
        storedTime(session.startedAt) <= finished &&
        finished < cutoff
      ) {
        if (await holdsSlot(id)) {
          result.keptSessions ??= [];
          result.keptSessions.push({ sessionId: id, reason: "slot" });
          continue;
        }
        const tree = session.worktree;
        if (
          tree &&
          (await pruneWorktree(
            tree,
            id,
            { apply: options.apply, explicit: false },
            result,
            () => allRecords(tree.path),
          ))
        ) {
          if (
            session.failure?.code === "owner_lost" &&
            (await active({ ...record, session }))
          ) {
            result.keptSessions ??= [];
            result.keptSessions.push({ sessionId: id, reason: "worktree" });
          }
          continue;
        }
        if (
          session.failure?.code === "owner_lost" &&
          (await active({ ...record, session }))
        ) {
          const all = inDirectory(directory, () => select(null, false).records);
          let retained = false;
          for (const { record: peer } of all.values()) {
            const other = peer.session.worktree;
            if (
              other &&
              usesPath(record, other.path) &&
              (await withWorktreeLock(other.path, () => ownsWorktree(other)))
            ) {
              retained = true;
              break;
            }
          }
          if (retained) {
            result.keptSessions ??= [];
            result.keptSessions.push({
              sessionId: id,
              reason: "worktree",
            });
            continue;
          }
        }
        candidates.set(id, name);
      }
    }
    result.selectedIds = [...candidates.keys()].sort();
    result.selectedCount = result.selectedIds.length;
    if (options.apply) {
      if (permissions)
        for (const [id, record] of permissionRecords) {
          try {
            await removeStalePermission(permissions, record);
          } catch (error) {
            candidates.delete(id);
            result.failedIds.push(id);
            console.error(
              `taube: could not prune permission channel for ${id}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      for (const [id, name] of candidates) {
        try {
          const deleted = await withSessionLock(id, async () => {
            const current = inDirectory(directory, () => readRecord(name));
            if (
              current?.session.id !== id ||
              (await holdsSlot(id)) ||
              !["completed", "failed", "interrupted"].includes(
                current.session.status,
              )
            )
              return false;
            const samples = storeDirectory(
              join(taubeHome(), "worktree-changes"),
            );
            if (samples) inDirectory(samples, () => removeJournal(id));
            const journals = storeDirectory(turns);
            if (journals) inDirectory(journals, () => removeJournal(id));
            const leases = storeDirectory(leasesPath);
            if (leases)
              inDirectory(leases, () => {
                try {
                  unlinkSync(id);
                } catch (error) {
                  if (!missing(error)) throw error;
                }
              });
            inDirectory(directory, () => unlinkSync(name));
            return true;
          });
          if (deleted) {
            const leases = storeDirectory(leasesPath);
            if (leases) inDirectory(leases, () => unlinkSync(`${id}.lock`));
            result.deletedCount++;
          }
        } catch (error) {
          result.failedIds.push(id);
          console.error(
            `taube: could not prune ${id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    return result;
  }
  const directory = storeDirectory(sessionsDirectory());
  if (!directory && explicit)
    throw new Error("No worktree for the selected session.");
  if (!directory) return result;
  return options.apply
    ? withPruneLock(directory, () => run(directory))
    : run(directory);
}
