import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DirectOptions } from "./direct-session.ts";
import { taubeHome } from "./home.ts";
import { canonical } from "./registry-overlay.ts";
import { isActive, listSessions } from "./sessions.ts";
import { sqliteDatabase } from "./sqlite.ts";
import { sessionTargetAliases } from "./targets.ts";

// SQLite holds the OS file lock until close or process death. Keep the file
// in place so every contender locks the same inode, including after a crash.
export async function acquireResume(
  target: string,
  cwd: string,
  dispatcher: string | null,
  {
    sourceId,
    sourceTarget,
    acpSessionId,
    sourceStatus,
  }: NonNullable<DirectOptions["resume"]>,
) {
  const directory = join(taubeHome(), "resume-locks");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const key = createHash("sha256")
    .update(JSON.stringify([sourceTarget, acpSessionId]))
    .digest("hex");
  const { DatabaseSync } = await sqliteDatabase();
  const lock = new DatabaseSync(join(directory, key));
  try {
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5)
        throw new Error("Another resume is active for this native session.");
      throw error;
    }
    // A competing resume may have completed while this caller read stdin.
    const aliases = await sessionTargetAliases();
    const sessions = await listSessions();
    const native = sessions.filter(
      (entry) =>
        entry.acpSessionId === acpSessionId &&
        (entry.targetId ?? canonical(entry.target, aliases)) === target,
    );
    const source = native.find((entry) => entry.id === sourceId);
    if (
      source?.status !== sourceStatus ||
      source.cwd !== cwd ||
      source.dispatcher !== dispatcher
    )
      throw new Error(
        `The ${sourceStatus} source is no longer available in the selected scope.`,
      );
    const nativeIds = new Set(native.map((entry) => entry.id));
    if (
      native.some((entry) => isActive(entry.status)) ||
      sessions.some(
        (entry) =>
          entry.status === "queued" &&
          entry.resumedFromSessionId &&
          nativeIds.has(entry.resumedFromSessionId),
      )
    )
      throw new Error("The native session is already running.");
    // ACP has no historical load. Follow recorded parent links rather than
    // wall-clock timestamps, which can tie or move backwards between runs.
    const parents = new Set(native.map((entry) => entry.resumedFromSessionId));
    const newer = native.find(
      (entry) =>
        entry.resumedFromSessionId &&
        entry.id !== sourceId &&
        !parents.has(entry.id),
    );
    if (newer)
      throw new Error(
        newer.dispatcher === dispatcher
          ? `A newer continuation exists: ${newer.id} (${newer.status}).`
          : "A newer continuation exists outside the selected scope.",
      );
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}
