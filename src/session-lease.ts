import { mkdir, open, rm, stat } from "node:fs/promises";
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

// With existingOnly, a lock file that is missing or removed while the caller
// waits yields undefined and is never recreated. Node 22.13 cannot open SQLite
// file: URIs, so this does not rely on SQLite's mode=rw. It pins the file
// first and checks after the lock that the path still names that file.
export async function withFileLock<T>(
  path: string,
  work: () => Promise<T>,
  timeoutMs = Infinity,
  existingOnly = false,
): Promise<T | undefined> {
  if (!existingOnly)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const pin = existingOnly ? await openExisting(path) : undefined;
  if (existingOnly && !pin) return;
  try {
    const { DatabaseSync } = await sqliteDatabase();
    const lock = new DatabaseSync(path);
    try {
      if (!(await acquire(lock, timeoutMs, pin, path))) return;
      if (pin && !(await sameFile(pin, path))) {
        // The file went away after the pin; opening the path may have created
        // an empty replacement, which nothing else uses.
        await rm(path, { force: true });
        return;
      }
      return await work();
    } finally {
      lock.close();
    }
  } finally {
    await pin?.close();
  }
}

// SQLite reports an I/O error to a waiter whose lock file was removed. That
// means the lock is gone, not that the disk failed.
async function acquire(
  lock: { exec(sql: string): void },
  timeoutMs: number,
  pin: Parameters<typeof sameFile>[0] | undefined,
  path: string,
) {
  try {
    return await beginImmediate(lock, timeoutMs);
  } catch (error) {
    if (pin && !(await sameFile(pin, path))) return false;
    throw error;
  }
}

async function openExisting(path: string) {
  try {
    return await open(path, "r+");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function sameFile(
  pin: { stat(): Promise<{ dev: number; ino: number }> },
  path: string,
) {
  try {
    const [held, named] = await Promise.all([pin.stat(), stat(path)]);
    return held.dev === named.dev && held.ino === named.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function beginImmediate(
  lock: { exec(sql: string): void },
  timeoutMs: number,
) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      lock.exec("BEGIN IMMEDIATE");
      return true;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      if (performance.now() >= deadline) return false;
      await delay(100);
    }
  }
}
