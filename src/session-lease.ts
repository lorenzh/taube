import { randomUUID } from "node:crypto";
import { link, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { taubeHome } from "./home.ts";
import { sqliteDatabase } from "./sqlite.ts";

export function leasePath(id: string) {
  if (!/^[\w-]+$/.test(id)) throw new Error("Invalid session ID for lease.");
  return join(taubeHome(), "leases", id);
}

export async function withSessionLock<T>(
  id: string,
  work: () => Promise<T>,
  timeoutMs = Infinity,
  lease = leasePath(id),
  existingOnly = false,
): Promise<T | undefined> {
  return withFileLock(`${lease}.lock`, work, timeoutMs, existingOnly);
}

// Opening an existing-only lock through a private hard link pins its inode.
// SQLite only reserves the lock here; these files never contain application data.
export async function withFileLock<T>(
  path: string,
  work: () => Promise<T>,
  timeoutMs = Infinity,
  existingOnly = false,
): Promise<T | undefined> {
  const { DatabaseSync } = await sqliteDatabase();
  if (!existingOnly)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const alias = existingOnly ? `${path}.${randomUUID()}` : undefined;
  if (alias && !(await linkExisting(path, alias))) return;
  try {
    const lock = await openLock(DatabaseSync, path, alias);
    if (!lock) return;
    try {
      if (!(await beginImmediate(lock, timeoutMs, path, alias))) return;
      if (alias && !(await sameFile(alias, path))) return;
      return await work();
    } finally {
      lock.close();
    }
  } finally {
    if (alias) await rm(alias, { force: true });
  }
}

async function openLock(
  DatabaseSync: typeof import("node:sqlite").DatabaseSync,
  path: string,
  alias?: string,
) {
  try {
    return new DatabaseSync(alias ?? path);
  } catch (error) {
    // Pruning a workflow moves its entire directory, including the private link.
    if (
      alias &&
      (error as { errcode?: number }).errcode === 14 &&
      !(await sameFile(alias, path))
    )
      return;
    throw error;
  }
}

async function linkExisting(path: string, alias: string) {
  try {
    await link(path, alias);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function sameFile(alias: string, path: string) {
  try {
    const [held, named] = await Promise.all([stat(alias), stat(path)]);
    return held.dev === named.dev && held.ino === named.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function beginImmediate(
  lock: { exec(sql: string): void },
  timeoutMs: number,
  path: string,
  alias?: string,
) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      lock.exec("BEGIN IMMEDIATE");
      return true;
    } catch (error) {
      const code = (error as { errcode?: number }).errcode ?? 0;
      // SQLite extends SQLITE_IOERR (10) with the failing operation.
      if ((code & 255) === 10 && alias && !(await sameFile(alias, path)))
        return false;
      if (code !== 5) throw error;
      if (performance.now() >= deadline) return false;
      await delay(100);
    }
  }
}
