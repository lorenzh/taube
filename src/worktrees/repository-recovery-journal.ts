// Gates every normal repository operation while recovery publishes its changes.
import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  durableJson,
  readPrivateJson,
  syncDirectory,
} from "../config/receiver-home.ts";
import { taubeHome } from "../home.ts";
import { isRecord } from "../shared/record.ts";
import { missing } from "./repository-git.ts";
import { idPattern, unverifiedRepository } from "./repository-record.ts";

export const recoveryDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function journalPath(id: string) {
  if (!idPattern.test(id)) throw unverifiedRepository();
  const dir = join(taubeHome(), "repository-recovery");
  const info = await lstat(dir).catch(missing);
  if (
    info &&
    (!info.isDirectory() ||
      info.mode & 0o077 ||
      (process.getuid && info.uid !== process.getuid()))
  )
    throw unverifiedRepository();
  return join(dir, `${id}.json`);
}

export async function readRecoveryJournal(id: string) {
  const raw = await readPrivateJson(await journalPath(id)).catch(() => {
    throw unverifiedRepository();
  });
  if (raw === undefined) return;
  if (
    !isRecord(raw) ||
    !isRecord(raw.plan) ||
    raw.plan.id !== id ||
    typeof raw.complete !== "boolean" ||
    raw.digest !== recoveryDigest(raw.plan)
  )
    throw unverifiedRepository();
  return { complete: raw.complete, plan: raw.plan };
}

export async function writeRecoveryJournal(
  id: string,
  plan: object,
  complete: boolean,
) {
  await durableJson(await journalPath(id), {
    plan,
    complete,
    digest: recoveryDigest(plan),
  });
}

export async function assertRecoveryIdle(id: string) {
  const journal = await readRecoveryJournal(id);
  if (!journal) return;
  if (!journal.complete) throw unverifiedRepository();
  const directory = dirname(await journalPath(id));
  await syncDirectory(directory);
  await syncDirectory(dirname(directory));
}

export async function recoveryProofPath(id: string, operation: string) {
  if (!/^[a-f0-9-]{36}$/.test(operation)) throw unverifiedRepository();
  return `${await journalPath(id)}.${operation}.proof`;
}

// Legacy adoption and automatic replacement cannot inherit delivery obligations.
export async function assertNoDeliveryBindings(id: string) {
  const directory = join(taubeHome(), "repository-delivery");
  const info = await lstat(directory).catch(missing);
  if (!info) return;
  if (
    !info.isDirectory() ||
    info.mode & 0o077 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw unverifiedRepository();
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const value = await readPrivateJson(join(directory, name));
    if (
      !isRecord(value) ||
      typeof value.repositoryId !== "string" ||
      !idPattern.test(value.repositoryId) ||
      value.repositoryId === id
    )
      throw unverifiedRepository();
  }
}
