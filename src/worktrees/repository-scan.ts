// Measure only managed files. Walking never asks Git to refresh an index.
import { lstat, opendir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function mountPoints() {
  if (process.platform !== "linux") return new Set<string>();
  const info = await readFile("/proc/self/mountinfo", "utf8");
  return new Set(
    info
      .trim()
      .split("\n")
      .map((line) =>
        line
          .split(" ")[4]
          .replace(/\\([0-7]{3})/g, (_, n) =>
            String.fromCharCode(Number.parseInt(n, 8)),
          ),
      ),
  );
}
export async function directoryIdentity(path: string) {
  const stats = await lstat(path, { bigint: true });
  if (!stats.isDirectory()) throw Error("unsafe_path");
  return {
    dev: stats.dev,
    key: `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`,
  };
}

export async function directoryNames(path: string) {
  try {
    await directoryIdentity(path);
    return await readdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
export async function smallFile(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 65536) throw Error("repository_invalid");
  return readFile(path, "utf8");
}

type Scan = {
  deadline: number;
  mounts: Set<string>;
  dev: bigint;
  seen: Set<string>;
};
function checkTime(scan: Scan) {
  if (Date.now() >= scan.deadline) throw Error("repository_scan_timeout");
}

async function walk(
  path: string,
  scan: Scan,
  sizes: Map<string, number | null>,
) {
  checkTime(scan);
  const stat = await lstat(path, { bigint: true });
  if (stat.dev !== scan.dev || scan.mounts.has(resolve(path)))
    throw Error("unsafe_path");
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) {
    const key = String(stat.ino);
    if (scan.seen.has(key)) return 0;
    if (stat.nlink > 1n) scan.seen.add(key);
    return Number(stat.size);
  }
  if (!stat.isDirectory()) throw Error("repository_unreadable");
  let bytes = 0;
  for await (const entry of await opendir(path)) {
    bytes += await walk(join(path, entry.name), scan, sizes);
  }
  if (sizes.has(path)) sizes.set(path, bytes);
  return bytes;
}

export async function scanRepository(
  path: string,
  deadline: number,
  mounts: Set<string>,
  trees: string[] = [],
) {
  const { dev } = await directoryIdentity(path);
  const sizes = new Map<string, number | null>(trees.map((t) => [t, null]));
  const sizeBytes = await walk(
    path,
    { dev, mounts, deadline, seen: new Set() },
    sizes,
  );
  return { sizeBytes, sizes };
}

export async function boundedMap<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
) {
  const out: R[] = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, 4) }, worker));
  return out;
}
