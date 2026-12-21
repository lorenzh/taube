// Keeps generation identity outside the cache directory, under the receiver's lock.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  durableJson,
  readPrivateJson,
  syncDirectory,
} from "../config/receiver-home.ts";
import { DispatchError } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";
import { withFileLock } from "../session-lease.ts";
import {
  ensureRepositoryHooks,
  inspectRepositoryGit,
  missing,
  repositoriesDirectory,
  repositoryGit,
} from "./repository-git.ts";
import {
  matchesMarker,
  publishMarker,
  readMarker,
} from "./repository-marker.ts";
import {
  type Generation,
  type Identity,
  idPattern,
  RepositoryDurabilityError,
  type RepositoryState,
  repositoryId,
  unverifiedRepository,
  validState,
} from "./repository-record.ts";
import {
  assertNoDeliveryBindings,
  assertRecoveryIdle,
} from "./repository-recovery-journal.ts";
import {
  publicRepositoryUrl,
  validateRepositoryUrl,
} from "./repository-url.ts";

export async function directoryIdentity(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(missing);
  if (!stat) return null;
  if (!stat.isDirectory()) throw unverifiedRepository();
  return { device: String(stat.dev), inode: String(stat.ino) };
}

export async function regularIdentity(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(missing);
  if (!stat?.isFile()) throw unverifiedRepository();
  return { device: String(stat.dev), inode: String(stat.ino) };
}

export function sameIdentity(left: Identity | null, right: Identity | null) {
  return (
    !!left &&
    !!right &&
    left.device === right.device &&
    left.inode === right.inode
  );
}

function repositoryFile(id: string) {
  if (!idPattern.test(id)) throw unverifiedRepository();
  return join(taubeHome(), "repository-state", `${id}.json`);
}

async function privateDirectory(path: string) {
  const info = await lstat(path).catch(missing);
  if (
    info &&
    (!info.isDirectory() ||
      info.mode & 0o077 ||
      (process.getuid && info.uid !== process.getuid()))
  )
    throw unverifiedRepository();
}

export async function readRepositoryState(
  id: string,
): Promise<RepositoryState | undefined> {
  const file = repositoryFile(id);
  try {
    await privateDirectory(dirname(file));
    const value = await readPrivateJson(file);
    if (value === undefined) return;
    if (validState(value, id)) return value as RepositoryState;
  } catch {
    throw unverifiedRepository();
  }
  throw unverifiedRepository();
}

export async function saveRepositoryState(id: string, state: RepositoryState) {
  const file = repositoryFile(id);
  await privateDirectory(dirname(file));
  if (!validState(state, id)) throw unverifiedRepository();
  await durableJson(file, state).catch(() => {
    throw new RepositoryDurabilityError();
  });
}

const lockContext = new AsyncLocalStorage<Map<string, { active: boolean }>>();

async function underRepositoryLock<T>(lock: string, action: () => Promise<T>) {
  const parent = lockContext.getStore();
  if (parent?.get(lock)?.active) return action();
  const lease = { active: true };
  const chain = new Map(parent);
  chain.set(lock, lease);
  return withFileLock(lock, () =>
    lockContext.run(chain, async () => {
      try {
        return await action();
      } finally {
        lease.active = false;
      }
    }),
  );
}

export async function withRepositoryLock<T>(
  id: string,
  action: () => Promise<T>,
  // An unexpected fault during a state transition means the cache may be
  // half-written, so it is classified as unverified ownership. A caller that
  // raises its own refusals inside the lock turns this off, because masking
  // them would hide the exact reason it found.
  classifyFaults = true,
) {
  if (!idPattern.test(id)) throw unverifiedRepository();
  const directory = join(taubeHome(), "repository-locks");
  await privateDirectory(directory);
  const lock = join(directory, id);
  const info = await lstat(lock).catch(missing);
  if (info && (!info.isFile() || info.nlink !== 1))
    throw unverifiedRepository();
  try {
    return (await underRepositoryLock(lock, action)) as T;
  } catch (error) {
    if (!classifyFaults || error instanceof DispatchError) throw error;
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw unverifiedRepository(error);
  }
}

export async function verifyDirectory(path: string, record: Generation) {
  if (
    !sameIdentity(
      await directoryIdentity(dirname(path)),
      record.cacheIdentity.root,
    ) ||
    !sameIdentity(await directoryIdentity(path), record.cacheIdentity.directory)
  )
    throw unverifiedRepository();
}

export async function verifiedRepository(path: string) {
  if (dirname(path) !== repositoriesDirectory()) throw unverifiedRepository();
  const id = path.slice(dirname(path).length + 1);
  await assertRecoveryIdle(id);
  const state = await readRepositoryState(id);
  if (!state?.committed || state.replacement) throw unverifiedRepository();
  await verifyDirectory(path, state.committed);
  if (
    !matchesMarker(
      await readMarker(join(path, "taube-generation")),
      state.committed,
    )
  )
    throw unverifiedRepository();
  return { state, record: state.committed };
}

export async function verifyBare(path: string) {
  const format = await repositoryGit(path, path, [
    "rev-parse",
    "--is-bare-repository",
  ]);
  if (
    format.trim() !== "true" ||
    !(await directoryIdentity(join(path, "objects"))) ||
    !(await directoryIdentity(join(path, "refs")))
  )
    throw unverifiedRepository();
  await regularIdentity(join(path, "HEAD"));
  await regularIdentity(join(path, "config"));
}

async function legacyDestination(path: string) {
  const { config } = await inspectRepositoryGit(path);
  const urls = config.filter(
    ({ scope, key }) => scope === "local" && key === "remote.origin.url",
  );
  if (urls.length !== 1) throw unverifiedRepository();
  return urls[0].value;
}

async function allocate(
  path: string,
  destination: string,
  state?: RepositoryState,
) {
  const id = repositoryId(destination);
  const root = await directoryIdentity(dirname(path));
  if (!root) throw unverifiedRepository();
  const directory = await directoryIdentity(path);
  if (directory) {
    if (
      state ||
      (await lstat(join(path, "taube-generation")).catch(missing)) ||
      (await readdir(path)).some((name) => name.startsWith("taube-generation."))
    )
      throw unverifiedRepository();
    await assertNoDeliveryBindings(id);
    for (const name of [".worktrees", "worktrees"]) {
      const directory = join(path, name);
      if (
        (await directoryIdentity(directory)) &&
        (await readdir(directory)).length
      )
        throw unverifiedRepository();
    }
    if ((await legacyDestination(path)) !== destination)
      throw unverifiedRepository();
    await verifyBare(path);
  }
  const generation = (state?.lastAllocatedGeneration ?? 0) + 1;
  const pending: NonNullable<RepositoryState["pending"]> = {
    id,
    source: "url",
    path,
    generation,
    continuityToken: randomUUID(),
    operationId: randomUUID(),
    createdAt: new Date().toISOString(),
    url: publicRepositoryUrl(destination),
    destination,
    cacheIdentity: { root, directory },
    ...(directory && { legacy: true }),
  };
  const next = { lastAllocatedGeneration: generation, pending, claims: {} };
  await saveRepositoryState(id, next);
  return next;
}

async function recordCacheDirectory(
  pending: NonNullable<RepositoryState["pending"]>,
  state: RepositoryState,
) {
  const { path, id, cacheIdentity } = pending;
  if (!sameIdentity(await directoryIdentity(dirname(path)), cacheIdentity.root))
    throw unverifiedRepository();
  const directory = await directoryIdentity(path);
  if (cacheIdentity.directory) {
    if (!sameIdentity(directory, cacheIdentity.directory))
      throw unverifiedRepository();
    return;
  }
  if (directory) throw unverifiedRepository();
  await mkdir(path, { mode: 0o700 });
  await syncDirectory(dirname(path));
  cacheIdentity.directory = await directoryIdentity(path);
  if (!cacheIdentity.directory) throw unverifiedRepository();
  await saveRepositoryState(id, state);
}

// Interrupted template-free initialization can only have created Git's empty layout.
async function emptyGitLayout(path: string) {
  const limits = new Map([
    ["", ["taube-generation", "HEAD", "config", "refs", "objects"]],
    ["refs", ["heads", "tags"]],
    ["objects", ["info", "pack"]],
  ]);
  for (const directory of [
    "",
    "refs",
    "refs/heads",
    "refs/tags",
    "objects",
    "objects/info",
    "objects/pack",
  ]) {
    const target = join(path, directory);
    if (!(await directoryIdentity(target))) continue;
    const entries = await readdir(target);
    if (entries.some((entry) => !limits.get(directory)?.includes(entry)))
      return false;
  }
  return true;
}

async function completeCreation(
  state: RepositoryState,
  pending: NonNullable<RepositoryState["pending"]>,
) {
  const { path, id, operationId, legacy, ...record } = pending;
  await recordCacheDirectory(pending, state);
  const marker = await readMarker(join(path, "taube-generation"));
  if (marker === undefined) {
    const temporary = `taube-generation.${operationId}.tmp`;
    if (
      legacy
        ? (await legacyDestination(path)) !== record.destination
        : (await readdir(path)).some((entry) => entry !== temporary)
    )
      throw unverifiedRepository();
    await verifyDirectory(path, pending);
    await publishMarker(path, pending, join(path, temporary));
  } else {
    if (!matchesMarker(marker, pending)) throw unverifiedRepository();
    await syncDirectory(path);
  }
  await verifyDirectory(path, pending);
  if (legacy) {
    if ((await legacyDestination(path)) !== record.destination)
      throw unverifiedRepository();
  } else {
    if (!(await emptyGitLayout(path))) throw unverifiedRepository();
    await repositoryGit(path, path, ["init", "--bare", "--template="]);
  }
  await verifyBare(path);
  await syncDirectory(path);
  await verifyDirectory(path, pending);
  const next = {
    lastAllocatedGeneration: state.lastAllocatedGeneration,
    committed: { ...record, id },
    claims: state.claims,
  };
  await saveRepositoryState(id, next);
  return next;
}

async function inspectEmptyUnusable(path: string) {
  const { config } = await inspectRepositoryGit(path);
  if (
    config.some(
      ({ scope, key }) => scope === "local" && key.startsWith("remote."),
    )
  )
    return false;
  return emptyGitLayout(path);
}

async function beginReplacement(
  path: string,
  state: RepositoryState,
  record: Generation,
) {
  try {
    await verifyBare(path);
    return false;
  } catch (error) {
    if (
      !(error instanceof DispatchError) ||
      error.failure.code !== "repo_prepare_failed" ||
      Object.keys(state.claims).length ||
      !(await inspectEmptyUnusable(path))
    )
      throw error;
  }
  await assertNoDeliveryBindings(record.id);
  state.replacement = randomUUID();
  await saveRepositoryState(record.id, state);
  return true;
}

export async function quarantinedDirectory(path: string) {
  const dir = join(dirname(path), ".quarantine");
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  await privateDirectory(dir);
  await syncDirectory(dirname(dir));
  return dir;
}

async function finishReplacement(
  path: string,
  state: RepositoryState,
  record: Generation,
): Promise<RepositoryState> {
  if (
    !sameIdentity(
      await directoryIdentity(dirname(path)),
      record.cacheIdentity.root,
    )
  )
    throw unverifiedRepository();
  await assertNoDeliveryBindings(record.id);
  const directory = await quarantinedDirectory(path);
  const target = join(directory, `${record.id}-${state.replacement}`);
  const active = await directoryIdentity(path);
  if (active) {
    await verifyDirectory(path, record);
    if (
      (await directoryIdentity(target)) ||
      !matchesMarker(
        await readMarker(join(path, "taube-generation")),
        record,
      ) ||
      !(await inspectEmptyUnusable(path))
    )
      throw unverifiedRepository();
    await rename(path, target);
  }
  if (
    !sameIdentity(
      await directoryIdentity(target),
      record.cacheIdentity.directory,
    ) ||
    !matchesMarker(await readMarker(join(target, "taube-generation")), record)
  )
    throw unverifiedRepository();
  await syncDirectory(directory);
  await syncDirectory(dirname(path));
  const retired = {
    lastAllocatedGeneration: state.lastAllocatedGeneration,
    retiredRoot: record.cacheIdentity.root,
    claims: {},
  };
  await saveRepositoryState(record.id, retired);
  return retired;
}

async function replacementOrReuse(
  path: string,
  state: RepositoryState,
  record: Generation,
) {
  if (!state.replacement) {
    await verifiedRepository(path);
    if (!(await beginReplacement(path, state, record))) return state;
  }
  return finishReplacement(path, state, record);
}

async function ensureRepositoryRoot(
  root: string,
  id: string,
  state?: RepositoryState,
) {
  if (!(await directoryIdentity(root))) {
    const history = await readdir(dirname(repositoryFile(id))).catch(missing);
    if (state || history?.length) throw unverifiedRepository();
    await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await syncDirectory(dirname(root));
  }
}

async function stateForPreparation(id: string, destination: string) {
  const initial = await readRepositoryState(id);
  if (!initial) {
    const files = await readdir(dirname(repositoryFile(id))).catch(missing);
    if (files?.some((file) => file.startsWith(`${id}.json.`)))
      throw unverifiedRepository();
  }
  if (initial) await syncDirectory(dirname(repositoryFile(id)));
  if (initial?.committed && initial.committed.destination !== destination)
    throw unverifiedRepository();
  return initial;
}

export async function prepareRepository(path: string, destination: string) {
  validateRepositoryUrl(destination);
  const id = repositoryId(destination);
  if (path !== join(repositoriesDirectory(), id)) throw unverifiedRepository();
  await assertRecoveryIdle(id);
  const initial = await stateForPreparation(id, destination);
  const state = initial?.committed
    ? await replacementOrReuse(path, initial, initial.committed)
    : initial;
  if (state?.committed) {
    if (state.committed.destination !== destination)
      throw unverifiedRepository();
    return state;
  }
  if (
    state?.retiredRoot &&
    !sameIdentity(await directoryIdentity(dirname(path)), state.retiredRoot)
  )
    throw unverifiedRepository();
  await ensureRepositoryRoot(dirname(path), id, state);
  await ensureRepositoryHooks();
  const next = state?.pending
    ? state
    : await allocate(path, destination, state);
  if (next.pending?.destination !== destination) throw unverifiedRepository();
  return completeCreation(next, next.pending);
}

export async function repositoryInventory() {
  const root = repositoriesDirectory();
  if (!(await directoryIdentity(root).catch(() => null))) return [];
  const names = (await readdir(root).catch(missing)) ?? [];
  const projected = await Promise.all(
    names
      .filter((id) => idPattern.test(id))
      .map(async (id) => {
        try {
          const path = join(root, id);
          const { record } = await verifiedRepository(path);
          await verifyBare(path);
          if (
            (await verifiedRepository(path)).record.continuityToken !==
            record.continuityToken
          )
            return;
          const { source, generation, createdAt, url } = record;
          return { id, source, generation, createdAt, url };
        } catch {
          return undefined;
        }
      }),
  );
  return projected.filter((entry) => entry !== undefined);
}
