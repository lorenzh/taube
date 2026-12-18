// The local cache of host observations. It is read-only evidence for a
// listing, so it never hands out an entry this reader cannot verify and never
// leaves a credential-bearing URL behind in the file.
import { readFile } from "node:fs/promises";
import type { describe } from "../host-status.ts";
import { publishJson } from "../sessions.ts";
import { publicRepositoryUrl } from "../worktrees/repository-url.ts";

export type Observation = Awaited<ReturnType<typeof describe>>;

export type CacheRow = {
  observation: Observation;
  generationAtProbe: string | null;
  observedAt: number;
};

export async function readInventoryCache(
  file: string,
  key: string,
): Promise<CacheRow[]> {
  try {
    const prior = JSON.parse(await readFile(file, "utf8"));
    if (Array.isArray(prior.rows)) {
      if (prior.key !== key) return await dropStaleCache(file);
      const rows: CacheRow[] = prior.rows.filter((row: CacheRow) => {
        const age = Date.now() - row?.observedAt;
        return (
          age >= 0 && age < 5000 && typeof row.observation?.name === "string"
        );
      });
      return await redactCachedRows(file, key, rows);
    }
    // A pre-0.9.0 cache kept unredacted receiver URLs under `result.hosts`.
    if (prior.result !== undefined) return await dropStaleCache(file);
  } catch {}
  return [];
}

// An entry written by a receiver that still derives its list from
// `remote.origin.url` can carry a credential. Redacting on read alone would
// leave it in the file, so a changed row is written back.
async function redactCachedRows(file: string, key: string, rows: CacheRow[]) {
  let changed = false;
  for (const row of rows) {
    const status = row.observation?.status;
    const stored = status?.repositories;
    if (!status || !Array.isArray(stored)) continue;
    const redacted = stored
      .filter((url) => typeof url === "string")
      .map(publicRepositoryUrl);
    if (redacted.join("\n") === stored.join("\n")) continue;
    status.repositories = redacted;
    changed = true;
  }
  if (changed) await publishJson(file, { key, rows });
  return rows;
}

// An unusable entry is overwritten rather than kept, so that no stale URL of
// an earlier cache format survives the read.
async function dropStaleCache(file: string): Promise<CacheRow[]> {
  await publishJson(file, { key: null, rows: [] });
  return [];
}
