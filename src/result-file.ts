import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionRecord } from "./sessions.ts";

export type ResultFileOutcome = {
  resultFile: string | null;
  resultFileSource: "final" | "transcript" | null;
  resultFileError?: string;
};

export const noResultFile: ResultFileOutcome = {
  resultFile: null,
  resultFileSource: null,
};

export function resultPaths(
  dir: string,
  sessions: Pick<SessionRecord, "id" | "requestId">[],
) {
  const names = sessions.map(({ requestId, id }) =>
    requestId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,128}$/.test(requestId)
      ? requestId
      : id,
  );
  // Falling back to a UUID can collide with another preferred request name.
  for (;;) {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const name of names) {
      const key = name.toLowerCase();
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
    if (!duplicates.size) return names.map((name) => join(dir, `${name}.md`));
    for (const [index, name] of names.entries()) {
      if (duplicates.has(name.toLowerCase())) names[index] = sessions[index].id;
    }
  }
}

export function resultFileFailure(
  path: string,
  error: unknown,
): ResultFileOutcome {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`taube: could not write result file ${path}: ${reason}`);
  return { ...noResultFile, resultFileError: reason };
}

export async function writeResultFile(
  path: string,
  turn: {
    turnNumber: number | null;
    finalResponse?: string | null;
    response?: string | null;
  },
  createDirectory = false,
): Promise<ResultFileOutcome> {
  const dir = dirname(path);
  const temporary = join(dir, `.taube-${randomUUID()}.tmp`);
  try {
    if (createDirectory) await mkdir(dir, { recursive: true });
    if (turn.turnNumber === null) return noResultFile;
    try {
      await writeFile(temporary, turn.finalResponse ?? turn.response ?? "", {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    return {
      resultFile: path,
      resultFileSource: turn.finalResponse != null ? "final" : "transcript",
    };
  } catch (error) {
    return resultFileFailure(path, error);
  }
}
