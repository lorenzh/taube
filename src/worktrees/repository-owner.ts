// The private record outside a managed cache binds its generation to one
// directory. Claims outlive the lock across network I/O and process failure.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  durableJson,
  readPrivateJson,
  syncDirectory,
  validReceiverHomeId,
} from "../config/receiver-home.ts";
import { taubeHome } from "../home.ts";
import { withFileLock } from "../session-lease.ts";
import { isRecord } from "../shared/record.ts";
import {
  RepositoryError,
  repositoryGit,
  validateRepositoryUrl,
} from "./repository-git.ts";

type Cache = {
  id: string;
  source: "url" | "local";
  url?: string;
  generation: string;
};
export type RepositoryClaim = Cache & {
  kind: "prepare" | "delivery" | "transfer";
  sessionId: string;
  token: string;
};
export type RepositoryState = Cache & {
  identity: string;
  claims: RepositoryClaim[];
};
type Request = Omit<RepositoryClaim, "token" | "generation"> & {
  generation?: string;
  objectFormat?: "sha1" | "sha256";
};
type Stored = RepositoryState & {
  phase: "creating" | "marking" | "ready" | "retiring";
  objectFormat?: "sha1" | "sha256";
};
export const repositoryId = (url: string) =>
  createHash("sha256").update(url).digest("hex");
function unsafe(): never {
  throw new RepositoryError("repo_config_unsafe");
}
function checkId(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) unsafe();
  return id;
}
export const repositoryPath = (id: string) =>
  join(taubeHome(), "repositories", checkId(id));
const outside = (id: string) =>
  join(taubeHome(), "repository-state", checkId(id));
const record = (id: string) => `${outside(id)}.json`;
const retired = (id: string) => `${outside(id)}.retired`;
const marker = (dir: string) => join(dir, ".taube-owner.json");
function absent(e: NodeJS.ErrnoException) {
  if (e.code !== "ENOENT") unsafe();
}
async function directory(path: string) {
  const info = await lstat(path, { bigint: true }).catch(absent);
  if (!info) return;
  if (
    !info.isDirectory() ||
    (process.getuid && info.uid !== BigInt(process.getuid()))
  )
    unsafe();
  return info;
}
async function identity(path: string) {
  const dir = await directory(path);
  if (!dir) return;
  const parent = await directory(dirname(path));
  if (!parent || parent.dev !== dir.dev) unsafe();
  return [dir.dev, dir.ino, dir.birthtimeNs].join(":");
}
async function privateDir(path: string) {
  await mkdir(path, { mode: 0o700, recursive: true });
  if (!(await directory(path))) unsafe();
}
export async function withRepositoryLock<T>(
  id: string,
  action: () => Promise<T>,
): Promise<T> {
  const lock = `${outside(id)}.lock`;
  await privateDir(dirname(lock));
  const result = await withFileLock(lock, async () => ({
    value: await action(),
  }));
  if (!result) unsafe();
  return result.value;
}
function validClaim(c: unknown, state: Cache) {
  return (
    isRecord(c) &&
    c.id === state.id &&
    c.generation === state.generation &&
    c.source === state.source &&
    c.url === state.url &&
    typeof c.sessionId === "string" &&
    typeof c.kind === "string" &&
    validReceiverHomeId(c.token) &&
    ["prepare", "delivery", "transfer"].includes(String(c.kind))
  );
}
async function load(id: string, path = record(id)) {
  const value = await readPrivateJson(path).catch(unsafe);
  if (value === undefined) return;
  if (
    !isRecord(value) ||
    value.id !== id ||
    !validReceiverHomeId(value.generation) ||
    typeof value.identity !== "string" ||
    typeof value.phase !== "string" ||
    !["marking", "creating", "ready", "retiring"].includes(
      String(value.phase),
    ) ||
    !Array.isArray(value.claims)
  )
    unsafe();
  const state = value as Stored;
  validateState(state, id, path);
  return state;
}
function validateState(state: Stored, id: string, path: string) {
  if (state.source === "url") {
    if (!state.url || repositoryId(validateRepositoryUrl(state.url)) !== id)
      unsafe();
  } else if (state.source !== "local" || state.url !== undefined) unsafe();
  if (
    !state.claims.every((c) => validClaim(c, state)) ||
    new Set(state.claims.map((c) => c.token)).size !== state.claims.length ||
    (state.objectFormat !== undefined &&
      state.objectFormat !== "sha1" &&
      state.objectFormat !== "sha256") ||
    (state.phase === "creating" &&
      (state.identity || state.claims.length !== 1)) ||
    (state.phase === "marking" && state.claims.length > 1) ||
    (state.phase === "retiring" && state.claims.length) ||
    (path === retired(id) && state.phase !== "retiring")
  )
    unsafe();
}
async function matches(state: Stored, path: string) {
  if (!state.identity || state.identity !== (await identity(path))) unsafe();
  const info = await lstat(marker(path)).catch(absent);
  if (info && (!info.isFile() || info.size > 4096)) unsafe();
  const proof = await readPrivateJson(marker(path)).catch(unsafe);
  if (proof === undefined) return false;
  if (
    !isRecord(proof) ||
    proof.id !== state.id ||
    proof.generation !== state.generation ||
    proof.identity !== state.identity
  )
    unsafe();
  return true;
}
async function ready(id: string) {
  const state = await load(id);
  if (state?.phase !== "ready" || !(await matches(state, repositoryPath(id))))
    unsafe();
  return state;
}
// Read-only inventory never creates locks or repairs an interrupted write.
export async function readRepository(
  id: string,
): Promise<RepositoryState | undefined> {
  try {
    return await ready(id);
  } catch {
    return;
  }
}
export async function readLegacyRepository(id: string) {
  const path = repositoryPath(id);
  if (
    (await load(id)) ||
    (await load(id, retired(id))) ||
    !(await identity(path)) ||
    (await lstat(marker(path)).catch(absent))
  )
    return;
  const url = (
    await repositoryGit(path, [
      "config",
      "--local",
      "--get-all",
      "remote.origin.url",
    ]).catch(() => "")
  ).replace(/\n$/, "");
  if (!url || repositoryId(url) !== id) return;
  if (
    (
      await repositoryGit(path, ["rev-parse", "--is-bare-repository"])
    ).trim() !== "true"
  )
    return;
  return validateRepositoryUrl(url);
}
async function publish(state: Stored) {
  const path = repositoryPath(state.id);
  if (!(await matches(state, path)))
    await durableJson(
      marker(path),
      { id: state.id, generation: state.generation, identity: state.identity },
      true,
    );
  if (!(await matches(state, path))) unsafe();
  if (state.claims.length) {
    const format = state.objectFormat === "sha256" ? "sha256" : "sha1";
    await repositoryGit(path, [
      "init",
      "--bare",
      "--template=",
      `--object-format=${format}`,
    ]);
    if (state.url)
      await repositoryGit(path, [
        "config",
        "--local",
        "remote.origin.url",
        state.url,
      ]);
  }
  const complete = { ...state, phase: "ready" as const };
  await durableJson(record(state.id), complete);
  return complete;
}
// Caller holds the external lock and must recheck after adoption.
export async function adoptLegacyRepository(id: string) {
  const dir = repositoryPath(id);
  const before = await identity(dir);
  const url = await readLegacyRepository(id);
  if (!before || !url || before !== (await identity(dir))) unsafe();
  const state: Stored = {
    id,
    generation: randomUUID(),
    identity: before,
    url,
    source: "url",
    phase: "marking",
    claims: [],
  };
  await durableJson(record(id), state, true);
  return publish(state);
}
function makeClaim(cache: Cache, request: Request): RepositoryClaim {
  const { id, generation, url, source } = cache;
  return {
    id,
    generation,
    url,
    source,
    kind: request.kind,
    sessionId: request.sessionId,
    token: randomUUID(),
  };
}
async function initialize(request: Request) {
  const { id, source, url, objectFormat } = request;
  if (source === "url" && !url) unsafe();
  const cache = { id, generation: randomUUID(), source, url };
  const state: Stored = {
    ...cache,
    objectFormat,
    identity: "",
    phase: "creating",
    claims: [makeClaim(cache, request)],
  };
  await durableJson(record(id), state, true);
  return resume(state);
}
async function resume(state: Stored) {
  const path = repositoryPath(state.id);
  if (state.phase === "creating") {
    // A crash between mkdir and identity publication leaves an unprovable
    // directory. Never assume an occupied pathname belongs to this attempt.
    await privateDir(dirname(path));
    await mkdir(path, { mode: 0o700 }).catch(unsafe);
    await syncDirectory(dirname(path));
    state.identity = (await identity(path)) ?? unsafe();
    state.phase = "marking";
    await durableJson(record(state.id), state);
  }
  return publish(state);
}
function requireRequest(request: Request, state: Stored) {
  if (
    request.source !== state.source ||
    (request.url && request.url !== state.url) ||
    (request.generation && request.generation !== state.generation) ||
    (request.objectFormat &&
      request.objectFormat !== (state.objectFormat ?? "sha1"))
  )
    unsafe();
}
async function existing(request: Request) {
  const { id } = request;
  const state = await load(id);
  if (state) {
    requireRequest(request, state);
    if (state.phase === "creating" || state.phase === "marking") {
      // These claims precede publication, so no transfer could have begun.
      const completed = await resume(state);
      return { ...completed, claims: [] };
    }
    return ready(id);
  }
  if (request.generation || request.kind === "delivery") unsafe();
  if (await identity(repositoryPath(id))) return adoptLegacyRepository(id);
}
export async function beginRepository(
  request: Request,
): Promise<RepositoryClaim> {
  const { id, url } = request;
  if (
    url !== undefined &&
    (request.source !== "url" ||
      repositoryId(validateRepositoryUrl(url)) !== id)
  )
    unsafe();
  if (request.kind === "delivery" && !request.generation) unsafe();
  return withRepositoryLock(id, async () => {
    const state = await existing(request);
    if (!state) return (await initialize(request)).claims[0];
    requireRequest(request, state);
    const claim = makeClaim(state, request);
    state.claims.push(claim);
    await durableJson(record(id), state);
    return claim;
  });
}
async function claimed(claim: RepositoryClaim) {
  const state = await ready(claim.id);
  if (
    !validClaim(claim, state) ||
    !state.claims.some(
      (c) =>
        c.token === claim.token &&
        c.kind === claim.kind &&
        c.sessionId === claim.sessionId,
    )
  )
    unsafe();
  return state;
}
export function verifyClaim(claim: RepositoryClaim): Promise<RepositoryState> {
  return withRepositoryLock(claim.id, () => claimed(claim));
}
export function finishClaim(claim: RepositoryClaim) {
  return withRepositoryLock(claim.id, async () => {
    const state = await claimed(claim);
    state.claims = state.claims.filter((c) => c.token !== claim.token);
    await durableJson(record(claim.id), state);
  });
}
// Prune calls these inside withRepositoryLock. The retired record moves
// outside the active slot before a new generation may start.
export async function retireRepository(id: string, generation: string) {
  const state = await ready(id);
  if (
    state.generation !== generation ||
    state.claims.length ||
    (await load(id, retired(id)))
  )
    unsafe();
  await durableJson(record(id), { ...state, phase: "retiring" });
  return (await recoverRetirement(id)) ?? unsafe();
}
export async function hasRetirement(id: string) {
  return (
    !!(await load(id, retired(id))) || (await load(id))?.phase === "retiring"
  );
}
export async function recoverRetirement(id: string) {
  const prior = await load(id, retired(id));
  const current = await load(id);
  const state = prior ?? current;
  if (state?.phase !== "retiring") return;
  const path = repositoryPath(id);
  const trash = join(dirname(outside(id)), "retired", state.generation);
  if (!prior) {
    if (!(await identity(trash))) {
      if (!(await matches(state, path))) unsafe();
      await privateDir(dirname(trash));
      await rename(path, trash);
      await syncDirectory(dirname(path));
      await syncDirectory(dirname(trash));
    }
    if (!(await matches(state, trash))) unsafe();
    await rename(record(id), retired(id));
    await syncDirectory(dirname(record(id)));
  } else if (!(await identity(trash))) {
    await rm(retired(id));
    await syncDirectory(dirname(record(id)));
    return;
  }
  // Once moved and recorded outside the active slot, cleanup may have
  // unlinked the marker as its final step just before a crash.
  if (
    !(await matches(state, trash)) &&
    (!prior || (await readdir(trash)).length)
  )
    unsafe();
  return trash;
}
