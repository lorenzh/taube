import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { taubeHome } from "../home.ts";
import {
  readCurrentSession,
  sessionRecordName,
  sessionsDirectory,
} from "../sessions.ts";
import type { Difficulty, ProfileAdapter, Rung } from "./config.ts";
import type { Profile } from "./profile.ts";
import type { filterRungs, selectRung } from "./select.ts";

type Eligibility = ReturnType<typeof filterRungs>[number];
type SelectionDetails = {
  profile: Profile;
  effectiveDifficulty: Difficulty;
  rungs: Eligibility[];
  chosenRung: Rung;
  strategy: ReturnType<typeof selectRung>["strategy"];
  selectionRuleVersion: number;
  profileAdapterType: ProfileAdapter["type"];
  profileModel: string;
  profileRequests: number;
  profileDurationMs: number;
};

type Measures = Record<string, unknown>;
type RecordIdentity = { sessionId: string; dispatcher: string | null };
type AutoRecord = RecordIdentity &
  Omit<SelectionDetails, "rungs"> & {
    rungs: (Eligibility & { eligible: boolean })[];
    createdAt: string;
    outcome: string;
    measures: Measures | null;
  };

function databasePath() {
  return join(taubeHome(), "records.sqlite");
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function openDatabase(path: string, readOnly = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile())
    throw new Error(`Expected a regular database file: ${path}`);

  // SQLite's mode=rw prohibits file creation even if the file disappears
  // after lstat. Use the absolute file URI so SQLite also handles spaces.
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", readOnly ? "ro" : "rw");
  // Load SQLite here so the single-file CLI does not import it at startup.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(uri.href, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function insertRecord({
  sessionId,
  dispatcher,
  profile,
  effectiveDifficulty,
  rungs,
  chosenRung,
  strategy,
  selectionRuleVersion,
  profileAdapterType,
  profileModel,
  profileRequests,
  profileDurationMs,
}: RecordIdentity & SelectionDetails) {
  const path = databasePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const db = openDatabase(path);
  if (!db) throw new Error(`Could not open database: ${path}`);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS records (
        session_id TEXT NOT NULL PRIMARY KEY,
        dispatcher TEXT,
        created_at TEXT NOT NULL,
        selection TEXT NOT NULL,
        outcome TEXT NOT NULL,
        measures TEXT
      )
    `);
    db.prepare(`
      INSERT INTO records (session_id, dispatcher, created_at, selection, outcome)
      VALUES (?, ?, ?, ?, 'selected')
    `).run(
      sessionId,
      dispatcher,
      new Date().toISOString(),
      JSON.stringify({
        profile,
        effectiveDifficulty,
        rungs: rungs.map(({ rung, reasons }) => ({
          rung,
          eligible: reasons.length === 0,
          reasons,
        })),
        chosenRung,
        strategy,
        selectionRuleVersion,
        profileAdapterType,
        profileModel,
        profileRequests,
        profileDurationMs,
      }),
    );
  } finally {
    db.close();
  }
}

export function finalizeRecord(
  sessionId: string,
  outcome: string,
  measures: Measures,
) {
  const db = openDatabase(databasePath());
  if (!db) throw new Error("Missing records.sqlite.");
  try {
    const { changes } = db
      .prepare(
        "UPDATE records SET outcome = ?, measures = ? WHERE session_id = ?",
      )
      .run(outcome, JSON.stringify(measures), sessionId);
    if (!changes) throw new Error(`No auto-selection record for ${sessionId}.`);
  } finally {
    db.close();
  }
}

export function deleteRecord(sessionId: string) {
  const db = openDatabase(databasePath());
  if (!db) return;
  try {
    db.prepare("DELETE FROM records WHERE session_id = ?").run(sessionId);
  } finally {
    db.close();
  }
}

async function markUnknownOutcomes(records: AutoRecord[]) {
  const pending = new Map(
    records
      .filter(({ outcome }) => outcome === "selected")
      .map((record) => [`${record.sessionId}.json`, record]),
  );
  if (!pending.size) return;
  const directory = sessionsDirectory();
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error) => {
      if (missing(error)) return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      (!pending.has(entry.name) &&
        !/^request-[\da-f]{64}\.json$/.test(entry.name))
    )
      continue;
    try {
      const session = await readCurrentSession(join(directory, entry.name));
      const record = pending.get(`${session.id}.json`);
      if (
        record &&
        ["completed", "failed", "interrupted"].includes(session.status) &&
        sessionRecordName(session) === entry.name
      ) {
        record.outcome = "unknown";
        pending.delete(`${session.id}.json`);
        if (!pending.size) break;
      }
    } catch (error) {
      // An unreadable JSON shape cannot establish a terminal session.
      if (
        !(error instanceof SyntaxError || error instanceof TypeError) &&
        !missing(error)
      )
        throw error;
    }
  }
}

export async function listRecords(
  dispatcher: string | null,
): Promise<AutoRecord[]> {
  const db = openDatabase(databasePath(), true);
  if (!db) return [];
  let records: AutoRecord[];
  try {
    const query = db.prepare(`
      SELECT session_id, dispatcher, created_at, selection, outcome, measures
      FROM records
      ${dispatcher === null ? "" : "WHERE dispatcher = ?"}
      ORDER BY created_at DESC, rowid DESC
    `);
    const rows = dispatcher === null ? query.all() : query.all(dispatcher);
    records = rows.map((row) => ({
      ...JSON.parse(row.selection as string),
      sessionId: row.session_id,
      dispatcher: row.dispatcher,
      createdAt: row.created_at,
      outcome: row.outcome,
      measures:
        row.measures === null ? null : JSON.parse(row.measures as string),
    }));
  } finally {
    db.close();
  }
  await markUnknownOutcomes(records);
  return records;
}
