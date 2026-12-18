// Keeps each preparation's claim and base ref independent of concurrent transfers.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { verifyReceiverHome } from "../config/receiver-home.ts";
import type { Worktree } from "../contract.ts";
import { currentOwner, ownerIsDead } from "../sessions.ts";
import {
  createWorktree,
  entries,
  git,
  listedWorktree,
  optionalGit,
  verifyCheckout,
  withWorktreeLock,
} from "../worktree.ts";
import { checkoutStore } from "./recover-checkout.ts";
import { repositoriesDirectory, repositoryTransfer } from "./repository-git.ts";
import {
  type Generation,
  type RepositoryClaim,
  RepositoryDurabilityError,
  repositoryId,
  unverifiedRepository,
} from "./repository-record.ts";
import {
  directoryIdentity,
  prepareRepository,
  regularIdentity,
  sameIdentity,
  saveRepositoryState,
  verifiedRepository,
  withRepositoryLock,
} from "./repository-state.ts";
import { repositoryError, validateRepositoryUrl } from "./repository-url.ts";

export type RepositoryOperation = {
  id: string;
  common: string;
  generation: number;
  continuityToken: string;
  operationId: string;
  operationToken: string;
  receiver?: string;
};

async function verifyReceiver(operation: { receiver?: string }) {
  if (operation.receiver) await verifyReceiverHome(operation.receiver);
}

async function currentOperation(operation: RepositoryOperation) {
  await verifyReceiver(operation);
  const { state, record } = await verifiedRepository(operation.common);
  const claim = state.claims[operation.operationId];
  if (
    record.generation !== operation.generation ||
    record.continuityToken !== operation.continuityToken
  )
    throw repositoryError(
      "repo_generation_changed",
      "The managed repository generation changed.",
    );
  if (
    record.id !== operation.id ||
    !claim ||
    claim.operationToken !== operation.operationToken ||
    claim.receiverHomeId !== operation.receiver ||
    claim.generation !== operation.generation
  )
    throw unverifiedRepository();
  return { state, record, claim };
}

async function reserve(
  destination: string,
  sessionId: string,
  receiver?: string,
) {
  const id = repositoryId(destination);
  const common = join(repositoriesDirectory(), id);
  return withRepositoryLock(id, async () => {
    await verifyReceiver({ receiver });
    const state = await prepareRepository(common, destination);
    const record = state.committed;
    if (!record) throw unverifiedRepository();
    const previous = Object.values(state.claims).filter(
      (claim) => claim.owner.sessionId === sessionId,
    );
    if (previous.length) {
      const [claim] = previous;
      if (
        previous.length !== 1 ||
        claim.checkout ||
        claim.phase !== "preparing" ||
        claim.receiverHomeId !== receiver ||
        !(await ownerIsDead(claim.owner.process)) ||
        (claim.baseRef && !claim.baseOid)
      )
        throw unverifiedRepository();
      claim.operationToken = randomUUID();
      claim.owner.process = await currentOwner();
      await saveRepositoryState(id, state);
      return operationHandle(record, common, claim);
    }
    const operationId = randomUUID();
    const operationToken = randomUUID();
    const claim: RepositoryClaim = {
      generation: record.generation,
      operationId,
      operationToken,
      receiverHomeId: receiver,
      owner: { sessionId, process: await currentOwner() },
      phase: "preparing",
      baseRef: null,
      baseOid: null,
    };
    state.claims[operationId] = claim;
    await saveRepositoryState(id, state);
    return operationHandle(record, common, claim);
  });
}

function operationHandle(
  record: Generation,
  common: string,
  claim: RepositoryClaim,
): RepositoryOperation {
  return {
    id: record.id,
    common,
    receiver: claim.receiverHomeId,
    generation: record.generation,
    continuityToken: record.continuityToken,
    operationId: claim.operationId,
    operationToken: claim.operationToken,
  };
}

async function baseRefOid(common: string, ref: string) {
  if (await optionalGit(common, 1, "symbolic-ref", "-q", ref))
    throw unverifiedRepository();
  return (
    await optionalGit(common, 1, "rev-parse", "--verify", "--quiet", ref)
  )?.trim();
}

async function fetchBase(
  operation: RepositoryOperation,
  ref: string,
  signal?: AbortSignal,
) {
  const { id, common, operationId } = operation;
  const baseRef = `refs/taube/base/${operationId}`;
  const preparation = await withRepositoryLock(id, async () => {
    const { state, claim, record } = await currentOperation(operation);
    if (
      claim.baseRef === baseRef &&
      claim.baseOid &&
      claim.baseOid === (await baseRefOid(common, baseRef))
    )
      return { kind: "existing" as const, oid: claim.baseOid };
    if (
      !record.destination ||
      claim.baseRef !== null ||
      (await baseRefOid(common, baseRef))
    )
      throw unverifiedRepository();
    claim.baseRef = baseRef;
    await saveRepositoryState(id, state);
    return { kind: "fetch" as const, destination: record.destination };
  });
  if (preparation.kind === "existing") return peelBase(common, preparation.oid);
  await repositoryTransfer(common, {
    kind: "fetch",
    destination: preparation.destination,
    refspec: `${ref}:${baseRef}`,
    signal,
  });
  return withRepositoryLock(id, async () => {
    const { state, claim } = await currentOperation(operation);
    const oid = await baseRefOid(common, baseRef);
    if (!oid || claim.baseRef !== baseRef || claim.baseOid !== null)
      throw unverifiedRepository();
    claim.baseOid = oid;
    await saveRepositoryState(id, state);
    return peelBase(common, oid);
  });
}

async function peelBase(common: string, oid: string) {
  return (await git(common, "rev-parse", "--verify", `${oid}^{commit}`)).trim();
}

export async function planRemoteWorktree(
  url: string,
  ref: string,
  sessionId: string,
  options: {
    receiver?: string;
    signal?: AbortSignal;
  } = {},
) {
  validateRepositoryUrl(url);
  if (!ref || ref.startsWith("-") || /[:*\s]/.test(ref))
    throw repositoryError(
      "repo_prepare_failed",
      "--ref requires a fetchable branch, tag or commit.",
    );
  if (
    !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(sessionId) ||
    sessionId.includes("..")
  )
    throw unverifiedRepository();
  const operation = await reserve(
    url,
    sessionId,
    options.receiver === "classic" ? undefined : options.receiver,
  );
  try {
    const base = await fetchBase(operation, ref, options.signal);
    const name = `run-${sessionId}`;
    const path = join(operation.common, ".worktrees", name);
    const tree: Worktree = {
      path,
      base,
      branch: `taube/${name}`,
      baseRef: ref,
      dirtyAtStart: false,
      rootSessionId: sessionId,
      changes: null,
      changesSeq: 0,
    };
    return { operation, tree, common: operation.common, cwd: path };
  } catch (error) {
    if (!(error instanceof RepositoryDurabilityError))
      await rollbackRepositoryOperation(operation).catch(() => undefined);
    throw error;
  }
}

async function checkoutIdentity(common: string, tree: Worktree) {
  const directory = await directoryIdentity(tree.path);
  // Git reports the administrative directory resolved, so the expected parent
  // is resolved too. A Taube home under a symlinked directory must still match,
  // while a link inside the cache resolves elsewhere and does not.
  const administrative = await realpath(join(common, "worktrees")).catch(
    () => undefined,
  );
  const admin = (
    await git(tree.path, "rev-parse", "--absolute-git-dir")
  ).trimEnd();
  if (!directory || !administrative || dirname(admin) !== administrative)
    throw unverifiedRepository();
  const administrativeDirectory = await directoryIdentity(admin);
  if (!administrativeDirectory) throw unverifiedRepository();
  return {
    directory,
    admin: administrativeDirectory,
    marker: await regularIdentity(join(admin, "taube.json")),
  };
}

export async function createRepositoryCheckout(
  operation: RepositoryOperation,
  tree: Worktree,
) {
  return withRepositoryLock(operation.id, () =>
    withWorktreeLock(tree.path, async () => {
      const { state, claim } = await currentOperation(operation);
      if (
        claim.phase !== "preparing" ||
        claim.checkout ||
        !claim.baseRef ||
        !claim.baseOid ||
        claim.baseOid !== (await baseRefOid(operation.common, claim.baseRef))
      )
        throw unverifiedRepository();
      if (
        claim.owner.sessionId !== tree.rootSessionId ||
        tree.path !==
          join(operation.common, ".worktrees", `run-${tree.rootSessionId}`) ||
        tree.branch !== `taube/run-${tree.rootSessionId}` ||
        tree.base !== (await peelBase(operation.common, claim.baseOid))
      )
        throw unverifiedRepository();
      await createWorktree(tree, operation.common);
      claim.checkout = await checkoutIdentity(operation.common, tree);
      await saveRepositoryState(operation.id, state);
    }),
  );
}

async function unchangedCheckout(path: string) {
  const tracked = await git(path, "ls-files", "-v", "-z");
  if (tracked.split("\0").some((entry) => /^[a-zS] /.test(entry))) return false;
  return !(await git(
    path,
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignored",
  ));
}

async function removeOwnedCheckout(
  operation: RepositoryOperation,
  tree: Worktree,
  claim: RepositoryClaim,
) {
  if (!claim.checkout) return false;
  const { common } = operation;
  await verifyCheckout(tree.path, {
    ...tree,
    owner: { rootSessionId: claim.owner.sessionId },
  });
  const identity = await checkoutIdentity(common, tree);
  const ref = `refs/heads/${tree.branch}`;
  if (
    !sameIdentity(identity.directory, claim.checkout.directory) ||
    !sameIdentity(identity.admin, claim.checkout.admin) ||
    !sameIdentity(identity.marker, claim.checkout.marker) ||
    (await baseRefOid(common, ref)) !== tree.base ||
    !(await unchangedCheckout(tree.path))
  )
    return false;
  await git(common, "worktree", "remove", tree.path);
  await git(common, "update-ref", "--no-deref", "-d", ref, tree.base);
  return true;
}

async function removeOwnedBase(
  operation: RepositoryOperation,
  claim: RepositoryClaim,
) {
  if (!claim.baseRef) return true;
  const current = await baseRefOid(operation.common, claim.baseRef);
  if (!current) return true;
  if (current !== claim.baseOid) return false;
  await git(
    operation.common,
    "update-ref",
    "--no-deref",
    "-d",
    claim.baseRef,
    current,
  );
  return true;
}

export async function rollbackRepositoryOperation(
  operation: RepositoryOperation,
  tree?: Worktree,
) {
  await withRepositoryLock(operation.id, async () => {
    const { state, claim } = await currentOperation(operation);
    if (claim.phase !== "preparing") return;
    if (
      tree &&
      !(await withWorktreeLock(tree.path, async () => {
        if (claim.checkout) return removeOwnedCheckout(operation, tree, claim);
        return (
          !(await directoryIdentity(tree.path)) &&
          !(await baseRefOid(operation.common, `refs/heads/${tree.branch}`))
        );
      }))
    )
      return;
    if (!tree && claim.checkout) return;
    if (!(await removeOwnedBase(operation, claim))) return;
    delete state.claims[operation.operationId];
    await saveRepositoryState(operation.id, state);
  });
}

export async function registerRepositoryOperation(
  operation: RepositoryOperation,
  tree: Worktree,
) {
  await withRepositoryLock(operation.id, async () => {
    const { state, claim } = await currentOperation(operation);
    if (!claim.checkout || claim.owner.sessionId !== tree.rootSessionId)
      throw unverifiedRepository();
    await verifyClaimCheckout(operation.common, tree, claim);
    claim.phase = "registered";
    await saveRepositoryState(operation.id, state);
  });
}

export async function verifyManagedCheckout(common: string, tree: Worktree) {
  const { state } = await verifiedRepository(common);
  if (!(await directoryIdentity(tree.path))) return;
  const claims = Object.values(state.claims).filter(
    (claim) => claim.owner.sessionId === tree.rootSessionId,
  );
  if (claims.length !== 1 || claims[0].phase !== "registered")
    throw unverifiedRepository();
  await verifyReceiver({ receiver: claims[0].receiverHomeId });
  await verifyClaimCheckout(common, tree, claims[0]);
}

async function verifyClaimCheckout(
  common: string,
  tree: Worktree,
  claim: RepositoryClaim,
) {
  if (!claim.checkout || claim.owner.sessionId !== tree.rootSessionId)
    throw unverifiedRepository();
  // Only cache-level identity is proven here. A detached HEAD, a moved base or
  // a foreign admin marker is a worktree state that pruning reports with its
  // own reason, and turning it into an unverified cache would hide it.
  const identity = await checkoutIdentity(common, tree);
  if (
    !sameIdentity(claim.checkout.directory, identity.directory) ||
    !sameIdentity(claim.checkout.admin, identity.admin) ||
    !sameIdentity(claim.checkout.marker, identity.marker)
  )
    throw unverifiedRepository();
}

async function verifyRecoveryStore(
  common: string,
  store?: Awaited<ReturnType<typeof checkoutStore>>,
) {
  if (!store) throw unverifiedRepository();
  const actual = await checkoutStore(common);
  if (actual.common !== store.common || !sameIdentity(actual, store))
    throw unverifiedRepository();
}

async function absentRegistration(common: string, tree: Worktree) {
  const ref = `refs/heads/${tree.branch}`;
  if ((await directoryIdentity(tree.path)) || (await baseRefOid(common, ref)))
    return false;
  const listed = await listedWorktree(tree.path);
  return !(await entries(common)).some((entry) =>
    [...listed, `branch ${ref}`].some((line) => entry.includes(line)),
  );
}

export async function recoverRepositoryOperation(
  url: string,
  tree: Worktree,
  {
    receiver,
    allowCreate,
    store,
  }: {
    receiver?: string;
    allowCreate: boolean;
    store?: Awaited<ReturnType<typeof checkoutStore>>;
  },
) {
  validateRepositoryUrl(url);
  const id = repositoryId(url);
  const common = join(repositoriesDirectory(), id);
  return withRepositoryLock(id, async () => {
    await verifyReceiver({ receiver });
    const { state, record } = await verifiedRepository(common);
    await verifyRecoveryStore(common, store);
    const claims = Object.values(state.claims).filter(
      (claim) => claim.owner.sessionId === tree.rootSessionId,
    );
    const [claim] = claims;
    if (
      claims.length !== 1 ||
      record.destination !== url ||
      claim.receiverHomeId !== receiver ||
      !claim.baseRef ||
      !claim.baseOid ||
      !(await ownerIsDead(claim.owner.process))
    )
      throw unverifiedRepository();
    if (
      (await baseRefOid(common, claim.baseRef)) !== claim.baseOid ||
      (await peelBase(common, claim.baseOid)) !== tree.base
    )
      throw unverifiedRepository();
    if (claim.checkout) await verifyClaimCheckout(common, tree, claim);
    else if (
      !allowCreate ||
      claim.phase !== "preparing" ||
      !(await absentRegistration(common, tree))
    )
      throw unverifiedRepository();
    claim.owner.process = await currentOwner();
    claim.operationToken = randomUUID();
    await saveRepositoryState(id, state);
    return {
      operation: operationHandle(record, common, claim),
      create: !claim.checkout,
    };
  });
}

export async function pushRepositoryResult(
  operation: RepositoryOperation,
  tree: Worktree,
  signal: AbortSignal,
) {
  const { id, common } = operation;
  const ref = `refs/heads/${tree.branch}`;
  const { destination, oid } = await withRepositoryLock(id, async () => {
    const { record, claim } = await currentOperation(operation);
    if (!record.destination || claim.phase !== "registered")
      throw unverifiedRepository();
    await verifyClaimCheckout(common, tree, claim);
    const oid = await baseRefOid(common, ref);
    if (!oid) throw unverifiedRepository();
    return { destination: record.destination, oid };
  });
  await repositoryTransfer(common, {
    kind: "push",
    destination,
    refspec: `${oid}:${ref}`,
    signal,
  });
  await withRepositoryLock(id, async () => {
    await currentOperation(operation);
  });
}
