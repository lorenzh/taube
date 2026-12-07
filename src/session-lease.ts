import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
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

export async function withFileLock<T>(
  path: string,
  work: () => Promise<T>,
  timeoutMs = Infinity,
  existingOnly = false,
): Promise<T | undefined> {
  if (!existingOnly)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await sqliteDatabase();
  let lock: InstanceType<typeof DatabaseSync>;
  try {
    lock = new DatabaseSync(
      existingOnly ? `${pathToFileURL(path).href}?mode=rw` : path,
    );
  } catch (error) {
    // A runner waking after prune must not recreate its deleted lock.
    if (existingOnly && (await lockFileDeleted(error, path))) return;
    throw error;
  }
  try {
    if (!(await beginImmediate(lock, timeoutMs))) return;
    return await work();
  } finally {
    lock.close();
  }
}

async function lockFileDeleted(error: unknown, path: string) {
  if ((error as { errcode?: number }).errcode !== 14) return false;
  try {
    await access(path);
  } catch (probe) {
    if ((probe as NodeJS.ErrnoException).code === "ENOENT") return true;
  }
  return false;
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
