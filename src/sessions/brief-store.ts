// Keeps the immutable opening brief outside the adapter's compacted context.
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { taubeHome } from "../home.ts";
import { uuidPattern } from "../session-channel.ts";
import { publishJson } from "../sessions.ts";

function briefPath(id: string) {
  if (!uuidPattern.test(id)) throw new Error("Invalid session ID.");
  return join(taubeHome(), "briefs", id);
}

export async function saveBrief(id: string, brief: string) {
  const path = briefPath(id);
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  await publishJson(path, brief);
}

export async function readBrief(id: string): Promise<string> {
  return JSON.parse(await readFile(briefPath(id), "utf8"));
}
