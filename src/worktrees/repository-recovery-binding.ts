// Reads the #287 private binding format without depending on its delivery runner.

import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  durableJson,
  readPrivateJson,
  receiverHomeId,
} from "../config/receiver-home.ts";
import { taubeHome } from "../home.ts";
import { holdsSlot } from "../session-queue.ts";
import {
  adapterIsGone,
  isTerminal,
  ownerIsDead,
  type StoredSession,
  sessionRecordName,
  sessionsDirectory,
} from "../sessions.ts";
import { isRecord } from "../shared/record.ts";
import { missing, repositoryGit } from "./repository-git.ts";
import {
  type Generation,
  idPattern,
  type RepositoryState,
  unverifiedRepository,
} from "./repository-record.ts";
import { recoveryDigest } from "./repository-recovery-journal.ts";
import {
  directoryIdentity,
  regularIdentity,
  sameIdentity,
} from "./repository-state.ts";
import { repositoryError } from "./repository-url.ts";

export type RecoveryBinding = Record<string, unknown> & {
  sessionId: string;
  dispatcher: string;
  receiverHomeId: string | null;
  repositoryId: string;
  source: "url" | "local";
  generation: number;
  continuityToken: string;
  destinationId: string | null;
  rootSessionId: string;
  branch: string;
  ref: string;
  base: string;
  objectFormat: string;
  pin?: string;
};
const sessionName = /^[a-z0-9][a-z0-9._-]{0,128}$/i;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function changed(ids: string[]) {
  return repositoryError(
    "repo_generation_changed",
    `Repository continuity could not be verified for sessions ${ids.join(", ")}. Preserve the result for recovery.`,
  );
}

function bindingPath(sessionId: string) {
  const hash = createHash("sha256").update(sessionId).digest("hex");
  return join(taubeHome(), "repository-delivery", `${hash}.json`);
}

export function validRecoveryBinding(value: unknown): value is RecoveryBinding {
  return (
    isRecord(value) &&
    typeof value.sessionId === "string" &&
    sessionName.test(value.sessionId) &&
    typeof value.repositoryId === "string" &&
    idPattern.test(value.repositoryId) &&
    typeof value.rootSessionId === "string" &&
    sessionName.test(value.rootSessionId) &&
    typeof value.dispatcher === "string" &&
    !!value.dispatcher.trim() &&
    (value.receiverHomeId === null ||
      typeof value.receiverHomeId === "string") &&
    ["url", "local"].includes(String(value.source)) &&
    Number.isSafeInteger(value.generation) &&
    typeof value.continuityToken === "string" &&
    (value.destinationId === null || typeof value.destinationId === "string") &&
    value.branch === `taube/run-${value.rootSessionId}` &&
    value.ref === `refs/taube/results/${value.sessionId}` &&
    typeof value.base === "string" &&
    oid.test(value.base) &&
    ["sha1", "sha256"].includes(String(value.objectFormat)) &&
    (value.pin === undefined ||
      (typeof value.pin === "string" && oid.test(value.pin)))
  );
}

export async function repositoryBindings(id: string) {
  const directory = join(taubeHome(), "repository-delivery");
  const stat = await lstat(directory).catch(missing);
  if (!stat) return [];
  if (
    !stat.isDirectory() ||
    stat.mode & 0o077 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw unverifiedRepository();
  const result: RecoveryBinding[] = [];
  for (const name of (await readdir(directory)).sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const value = await readPrivateJson(join(directory, name));
    if (
      !validRecoveryBinding(value) ||
      bindingPath(value.sessionId) !== join(directory, name)
    )
      throw unverifiedRepository();
    if (value.repositoryId === id) result.push(value);
  }
  return result;
}

export async function readRecoveryBinding(id: string) {
  return readPrivateJson(bindingPath(id));
}

export function migratedBinding(old: RecoveryBinding, record: Generation) {
  const { evidence: _evidence, ...rest } = old;
  return {
    ...rest,
    generation: record.generation,
    continuityToken: record.continuityToken,
  };
}

export async function migrateBinding(old: RecoveryBinding, record: Generation) {
  const next = migratedBinding(old, record);
  const path = bindingPath(old.sessionId);
  const current = await readRecoveryBinding(old.sessionId);
  if (recoveryDigest(current ?? null) === recoveryDigest(next)) return;
  if (recoveryDigest(current ?? null) !== recoveryDigest(old))
    throw changed([old.sessionId]);
  await durableJson(path, next);
}

async function quiescent(record: StoredSession) {
  return (
    isTerminal(record.session.status) &&
    !(await holdsSlot(record.session.id)) &&
    (await ownerIsDead(record.owner)) &&
    (await adapterIsGone(record.owner, record.session.adapterProcess))
  );
}

async function ownedQuiescent(record: StoredSession, name: string) {
  return sessionRecordName(record.session) === name && quiescent(record);
}

async function readRecoverySession(path: string) {
  const raw = await readPrivateJson(path).catch(() => undefined);
  if (
    !isRecord(raw) ||
    !isRecord(raw.session) ||
    typeof raw.session.id !== "string"
  )
    throw unverifiedRepository();
  return raw as StoredSession;
}

export async function assertQuiescent(
  common: string,
  state: RepositoryState,
  bindings: RecoveryBinding[],
  repositoryPath = common,
) {
  const records = new Map<string, StoredSession>();
  const directory = sessionsDirectory();
  const info = await lstat(directory).catch(missing);
  if (info && !info.isDirectory()) throw unverifiedRepository();
  const entries = await readdir(directory, {
    withFileTypes: true,
  }).catch(missing);
  const required = new Set([
    ...Object.values(state.claims).map((claim) => claim.owner.sessionId),
    ...bindings.map((binding) => binding.sessionId),
  ]);
  for (const entry of entries ?? []) {
    if (!entry.name.endsWith(".json")) continue;
    if (!entry.isFile()) throw unverifiedRepository();
    const record = await readRecoverySession(join(directory, entry.name));
    const session = record.session;
    if (
      !required.has(session.id) &&
      ![session.worktree?.path, session.cwd].some(
        (p) => p === common || p?.startsWith(`${common}/`),
      )
    )
      continue;
    if (records.has(session.id) || !(await ownedQuiescent(record, entry.name)))
      throw changed([session.id]);
    records.set(session.id, record);
  }
  await assertClaimsQuiescent(state, records, { common, repositoryPath });
  await verifyRegistrations(repositoryPath, records);
  return records;
}

async function verifyRegistrations(
  common: string,
  records: Map<string, StoredSession>,
) {
  const paths = new Set(
    [...records.values()].map(({ session }) => session.worktree?.path),
  );
  const output = await repositoryGit(common, common, [
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]);
  for (const entry of output.split("\0\0").filter(Boolean)) {
    const fields = entry.split("\0");
    if (fields.includes("bare")) continue;
    if (
      !fields[0]?.startsWith("worktree ") ||
      !paths.has(fields[0].slice("worktree ".length))
    )
      throw unverifiedRepository();
  }
}

async function assertClaimsQuiescent(
  state: RepositoryState,
  records: Map<string, StoredSession>,
  paths: { common: string; repositoryPath: string },
) {
  for (const claim of Object.values(state.claims)) {
    const session = records.get(claim.owner.sessionId)?.session;
    if (
      claim.phase !== "registered" ||
      !session?.worktree ||
      !(await ownerIsDead(claim.owner.process))
    )
      throw changed([claim.owner.sessionId]);
    await verifyClaimCheckout(paths, claim, session.worktree).catch(() => {
      throw changed([claim.owner.sessionId]);
    });
  }
}

async function verifyClaimCheckout(
  { common, repositoryPath }: { common: string; repositoryPath: string },
  claim: RepositoryState["claims"][string],
  tree: NonNullable<StoredSession["session"]["worktree"]>,
) {
  const identity = claim.checkout;
  if (
    !identity ||
    tree.path !== join(common, ".worktrees", `run-${claim.owner.sessionId}`) ||
    tree.rootSessionId !== claim.owner.sessionId
  )
    throw unverifiedRepository();
  const physical = join(repositoryPath, relative(common, tree.path));
  if (!sameIdentity(await directoryIdentity(physical), identity.directory))
    throw unverifiedRepository();
  const pointer = join(physical, ".git");
  await regularIdentity(pointer);
  const target = /^gitdir: (.+)\n?$/.exec(await readFile(pointer, "utf8"));
  const originalAdmin = target && resolve(tree.path, target[1]);
  if (!originalAdmin || dirname(originalAdmin) !== join(common, "worktrees"))
    throw unverifiedRepository();
  const admin = join(repositoryPath, "worktrees", basename(originalAdmin));
  if (
    !sameIdentity(await directoryIdentity(admin), identity.admin) ||
    !sameIdentity(
      await regularIdentity(join(admin, "taube.json")),
      identity.marker,
    )
  )
    throw unverifiedRepository();
}

async function exactRef(common: string, ref: string) {
  const output = await repositoryGit(common, common, [
    "for-each-ref",
    "--format=%(refname) %(objectname) %(symref)",
    ref,
  ]);
  const exact = output.split("\n").find((line) => line.startsWith(`${ref} `));
  return exact?.endsWith(" ") ? exact.split(" ")[1] : undefined;
}

export async function verifyRecoveryBinding(
  binding: RecoveryBinding,
  input: {
    common: string;
    repositoryPath?: string;
    generation: Generation;
    sessions: Map<string, StoredSession>;
    dispatcher?: string;
  },
) {
  const { common, generation, sessions, dispatcher } = input;
  const session = sessions.get(binding.sessionId)?.session;
  const tree = session?.worktree;
  if (
    binding.attempt !== undefined ||
    !binding.pin ||
    !tree ||
    !session ||
    binding.generation !== generation.generation ||
    binding.continuityToken !== generation.continuityToken ||
    binding.source !== generation.source ||
    binding.destinationId !== (generation.destination ? generation.id : null) ||
    binding.dispatcher !== dispatcher ||
    session.dispatcher !== dispatcher ||
    (binding.receiverHomeId !== null &&
      binding.receiverHomeId !== (await receiverHomeId())) ||
    tree.rootSessionId !== binding.rootSessionId ||
    tree.branch !== binding.branch ||
    tree.base !== binding.base ||
    tree.path !== join(common, ".worktrees", `run-${binding.rootSessionId}`)
  )
    throw changed([binding.sessionId]);
  const repository = Reflect.get(tree, "repository");
  const delivery = Reflect.get(tree, "delivery");
  if (
    repository !== undefined &&
    (!isRecord(repository) ||
      repository.id !== generation.id ||
      repository.source !== generation.source)
  )
    throw changed([binding.sessionId]);
  if (
    delivery !== undefined &&
    (!isRecord(delivery) ||
      delivery.ref !== binding.ref ||
      (delivery.oid !== null && delivery.oid !== binding.pin))
  )
    throw changed([binding.sessionId]);
  await verifyPinnedRecoveryObjects(
    input.repositoryPath ?? common,
    binding,
  ).catch(() => {
    throw changed([binding.sessionId]);
  });
}

export async function verifyPinnedRecoveryObjects(
  common: string,
  binding: RecoveryBinding,
) {
  const branch = await exactRef(common, `refs/heads/${binding.branch}`);
  if (
    (
      await repositoryGit(common, common, ["rev-parse", "--show-object-format"])
    ).trim() !== binding.objectFormat ||
    (await exactRef(common, binding.ref)) !== binding.pin ||
    !branch ||
    !binding.pin
  )
    throw changed([binding.sessionId]);
  await repositoryGit(common, common, [
    "merge-base",
    "--is-ancestor",
    binding.pin,
    branch,
  ]);
  await repositoryGit(common, common, [
    "merge-base",
    "--is-ancestor",
    binding.base,
    binding.pin as string,
  ]);
  await repositoryGit(common, common, [
    "fsck",
    "--full",
    "--no-reflogs",
    binding.base,
    binding.pin as string,
  ]);
}

export function confirmedBinding(binding: RecoveryBinding) {
  const evidence = binding.evidence;
  return (
    !!binding.pin &&
    isRecord(evidence) &&
    typeof evidence.updatedAt === "string" &&
    Number.isFinite(Date.parse(evidence.updatedAt)) &&
    evidence.ref === binding.ref &&
    evidence.oid === binding.pin &&
    (binding.source === "url"
      ? evidence.status === "pushed"
      : evidence.status === "fetched" &&
        evidence.settled === true &&
        typeof evidence.acknowledgementId === "string" &&
        !!evidence.acknowledgementId)
  );
}
