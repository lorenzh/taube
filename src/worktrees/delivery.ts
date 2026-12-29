import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRecord, Worktree } from "../contract.ts";
import { withSessionLock } from "../session-lease.ts";
import {
  isTerminal,
  publishCommittedSession,
  type StoredSession,
  sessionRecordPath,
} from "../sessions.ts";
import { RepositoryError, repositoryGit } from "./repository-git.ts";
import {
  beginRepository,
  finishClaim,
  type RepositoryClaim,
  repositoryPath,
  verifyClaim,
} from "./repository-owner.ts";

type Delivery = NonNullable<Worktree["delivery"]>;
type Origin = NonNullable<Worktree["repository"]>;
export function pendingDelivery(
  source: Origin["source"],
  id: string,
): Delivery {
  return {
    mode: source === "url" ? "push" : "host",
    status: "pending",
    ref: `refs/taube/results/${id}`,
    oid: null,
    headOid: null,
    uncommitted: null,
    errorCode: null,
    updatedAt: new Date().toISOString(),
  };
}

function validate(tree: Worktree, id: string) {
  const repo = tree.repository;
  if (
    !repo?.generation ||
    !/^[\w-]+$/.test(id) ||
    !/^[\w-]+$/.test(tree.rootSessionId) ||
    tree.branch !== `taube/run-${tree.rootSessionId}` ||
    tree.delivery?.ref !== `refs/taube/results/${id}`
  )
    throw new Error("Missing or invalid repository delivery target.");
  return repo;
}

async function claimDelivery(tree: Worktree, id: string) {
  const { id: cache, source, generation } = validate(tree, id);
  return beginRepository({
    id: cache,
    generation,
    source,
    sessionId: id,
    kind: "delivery",
  });
}

async function revision(root: string, ref: string) {
  const oid = (
    await repositoryGit(root, ["rev-parse", "--verify", `${ref}^{commit}`])
  ).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))
    throw new Error("Invalid commit ID.");
  return oid;
}

async function checkPin(claim: RepositoryClaim, result: Delivery) {
  await verifyClaim(claim);
  const root = repositoryPath(claim.id);
  if (!result.oid || (await revision(root, result.ref)) !== result.oid)
    throw new Error("Pinned session result changed.");
  return root;
}

function failed(result: Delivery, errorCode: string): Delivery {
  return {
    ...result,
    status: "failed",
    errorCode,
    updatedAt: new Date().toISOString(),
  };
}

async function pin(tree: Worktree, claim: RepositoryClaim, result: Delivery) {
  await verifyClaim(claim);
  const root = repositoryPath(claim.id);
  if (
    tree.path !== join(root, ".worktrees", `run-${tree.rootSessionId}`) ||
    (
      await repositoryGit(tree.path, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ])
    ).trim() !== root
  )
    throw new Error("Repository worktree changed.");
  const oid = await revision(tree.path, "HEAD");
  await repositoryGit(root, ["update-ref", result.ref, oid, ""]);
  result.headOid = oid;
  result.oid = oid;
  const ref = `refs/heads/${tree.branch}`;
  const head = await repositoryGit(tree.path, [
    "symbolic-ref",
    "-q",
    "HEAD",
  ]).catch((error) => {
    if (error instanceof RepositoryError && error.code === 1) return "";
    throw error;
  });
  if (head.trim() !== ref || (await revision(root, ref)) !== oid)
    return failed(result, "repo_result_head_changed");
  return { ...result, status: "ready" as const };
}

// A non-fast-forward response also occurs when a later runner already
// delivered this result. Verify ancestry against the advertised remote tip.
async function alreadyDelivered(
  root: string,
  url: string,
  ref: string,
  { oid, signal }: { oid: string; signal?: AbortSignal },
) {
  const tip = (
    await repositoryGit(root, ["ls-remote", "--refs", "--", url, ref], {
      transfer: true,
      signal,
    })
  )
    .trim()
    .split(/\s+/)[0];
  if (tip === oid) return true;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)) return false;
  await repositoryGit(
    root,
    ["fetch", "--no-write-fetch-head", "--no-tags", "--", url, ref],
    { transfer: true, signal },
  );
  try {
    await repositoryGit(root, ["merge-base", "--is-ancestor", oid, tip]);
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
}

async function push(
  tree: Worktree,
  claim: RepositoryClaim,
  result: Delivery,
  signal?: AbortSignal,
): Promise<Delivery> {
  const root = await checkPin(claim, result);
  const { url } = await verifyClaim(claim);
  if (!url || !result.oid) throw new Error("No URL for this repository.");
  const ref = `refs/heads/${tree.branch}`;
  try {
    await repositoryGit(root, ["push", "--", url, `${result.oid}:${ref}`], {
      transfer: true,
      signal,
    });
  } catch (error) {
    const message = (error as { stderr?: string }).stderr ?? "";
    if (/non-fast-forward|fetch first/i.test(message)) {
      if (
        !(await alreadyDelivered(root, url, ref, { oid: result.oid, signal }))
      )
        return failed(result, "repo_push_conflict");
    } else if (/rejected/i.test(message))
      return failed(result, "repo_push_rejected");
    else return failed(result, pushFailure(error));
  }
  await checkPin(claim, result);
  return {
    ...result,
    status: "pushed",
    errorCode: null,
    updatedAt: new Date().toISOString(),
  };
}

function pushFailure(error: unknown) {
  if (
    error instanceof RepositoryError &&
    [
      "repo_config_unsafe",
      "repo_transfer_timeout",
      "repo_transport_denied",
    ].includes(error.failure.code)
  )
    return error.failure.code;
  return "repo_push_failed";
}

export async function deliverResult(
  id: string,
  tree: Worktree,
  { partial, signal }: { partial: boolean; signal: AbortSignal },
  save: (delivery: Delivery) => Promise<unknown>,
) {
  const warnings: string[] = [];
  if (!tree.repository || !tree.delivery) return warnings;
  let result: Delivery = {
    ...tree.delivery,
    partial: partial || undefined,
    uncommitted: tree.changes?.uncommitted ?? null,
  };
  let claim: RepositoryClaim | undefined;
  try {
    claim = await claimDelivery(tree, id);
    result = await pin(tree, claim, result);
    if (!partial && result.mode === "push" && result.status === "ready")
      result = await push(tree, claim, result, signal);
    await verifyClaim(claim);
  } catch (error) {
    result = failed(result, pushFailure(error));
  }
  result.updatedAt = new Date().toISOString();
  await save(result);
  if (claim)
    await finishClaim(claim).catch(() =>
      warnings.push("taube: repository delivery claim retained for recovery"),
    );
  if (result.uncommitted)
    warnings.push(
      `taube: ${result.uncommitted} uncommitted file(s) remain. Run taube sessions resume ${id} --prompt "Review and commit the remaining changes"`,
    );
  if (result.errorCode)
    warnings.push(
      `taube: ${result.errorCode} for ${id} (${result.oid ?? tree.path}). Retry with taube sessions push ${id}`,
    );
  return warnings;
}

function finished(session: SessionRecord) {
  const { worktree: tree, id } = session;
  if (!isTerminal(session.status) || !tree?.delivery?.oid)
    throw new Error(
      "A finished session with a pinned repository result is required.",
    );
  validate(tree, id);
  return { tree, result: tree.delivery };
}

async function recordEvidence(session: SessionRecord, next: Delivery) {
  const { tree } = finished(session);
  return withSessionLock(session.id, async () => {
    const path = sessionRecordPath(session);
    const stored: StoredSession = JSON.parse(await readFile(path, "utf8"));
    const current = finished(stored.session);
    if (
      stored.session.id !== session.id ||
      stored.session.dispatcher !== session.dispatcher ||
      current.tree.repository?.id !== tree.repository?.id ||
      current.tree.repository?.generation !== tree.repository?.generation ||
      current.tree.branch !== tree.branch ||
      current.result.oid !== next.oid ||
      current.result.ref !== next.ref
    )
      throw new Error("Session result changed during delivery.");
    if (
      current.result.status === "pushed" ||
      (current.result.status === "fetched" && next.status === "failed")
    )
      return current.result;
    current.tree.delivery = next;
    await publishCommittedSession(path, stored);
    return next;
  });
}

// The caller retains its transfer claim until this acknowledgement is durable.
export async function acknowledgeFetch(
  session: SessionRecord,
  oid: string,
): Promise<void> {
  const { tree, result } = finished(session);
  if (oid !== result.oid) throw new Error("Unexpected result acknowledgement.");
  const claim = await claimDelivery(tree, session.id);
  try {
    await checkPin(claim, result);
    await recordEvidence(session, {
      ...result,
      status: "fetched",
      errorCode: null,
      updatedAt: new Date().toISOString(),
    });
  } finally {
    await finishClaim(claim);
  }
}

export async function retryPush(session: SessionRecord) {
  const { tree, result } = finished(session);
  if (result.mode !== "push" || tree.repository?.source !== "url")
    throw new Error("This session has no push target.");
  const claim = await claimDelivery(tree, session.id);
  try {
    const next = await push(tree, claim, result).catch((error) =>
      failed(result, pushFailure(error)),
    );
    await checkPin(claim, result);
    const evidence = await recordEvidence(session, next);
    return {
      sessionId: session.id,
      status: session.status,
      delivery: evidence,
      errorCode: next.errorCode,
    };
  } finally {
    await finishClaim(claim);
  }
}
