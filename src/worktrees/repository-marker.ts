// Publishes a generation marker atomically after its directory identity is recorded.
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { readPrivateJson, syncDirectory } from "../config/receiver-home.ts";
import { isRecord } from "../shared/record.ts";
import { missing } from "./repository-git.ts";
import { type Generation, unverifiedRepository } from "./repository-record.ts";

function markerValue(record: Generation) {
  return {
    id: record.id,
    generation: record.generation,
    continuityToken: record.continuityToken,
  };
}

export async function readMarker(path: string) {
  try {
    return await readPrivateJson(path);
  } catch {
    throw unverifiedRepository();
  }
}

export function matchesMarker(value: unknown, record: Generation) {
  return (
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    value.id === record.id &&
    value.generation === record.generation &&
    value.continuityToken === record.continuityToken
  );
}

export async function publishMarker(
  path: string,
  record: Generation,
  temporary: string,
) {
  const info = await lstat(temporary).catch(missing);
  if (
    info &&
    (!info.isFile() ||
      info.nlink !== 1 ||
      info.mode & 0o077 ||
      (process.getuid && info.uid !== process.getuid()))
  )
    throw unverifiedRepository();
  if (info) await rm(temporary);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    await file.writeFile(JSON.stringify(markerValue(record)));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, join(path, "taube-generation"));
  await syncDirectory(path);
}
