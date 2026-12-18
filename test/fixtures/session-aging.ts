import { readFile, writeFile } from "node:fs/promises";
import type { StoredSession } from "../../src/sessions.ts";

const now = Date.parse("2030-01-01T00:00:00.000Z");
export const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

export function sessionAgingEnv() {
  const preload = `data:text/javascript,Date.now%20%3D%20()%20%3D%3E%20${now}`;
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`]
      .filter(Boolean)
      .join(" "),
  };
}

export async function ageSessionRecord(path: string, ageMs: number) {
  const stored: StoredSession = JSON.parse(await readFile(path, "utf8"));
  // Ordinary session prune compares the persisted finishedAt to Date.now()
  // minus the age threshold. startedAt must be no later than finishedAt.
  const finished = now - ageMs;
  stored.session.finishedAt = new Date(finished).toISOString();
  stored.session.startedAt = new Date(finished - 1000).toISOString();
  await writeFile(path, JSON.stringify(stored));
  return stored;
}
