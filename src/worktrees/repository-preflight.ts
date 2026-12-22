import { RepositoryError, repositoryGit } from "./repository-git.ts";
import {
  type RepositoryClaim,
  repositoryPath,
  verifyClaim,
} from "./repository-owner.ts";

export function fetchFailure(error: unknown): never {
  if (
    !(error instanceof RepositoryError) ||
    error.failure.code !== "repo_prepare_failed"
  )
    throw error;
  const { code, stderr } = error;
  if (/couldn't find remote ref/i.test(stderr))
    throw new RepositoryError("repo_ref_not_found", code, stderr);
  if (/permission denied|authentication failed/i.test(stderr))
    throw new RepositoryError("repo_auth_failed", code, stderr);
  throw new RepositoryError("repo_fetch_failed", code, stderr);
}

export async function dryRunPush(
  claim: RepositoryClaim,
  oid: string,
  signal?: AbortSignal,
) {
  const { url } = await verifyClaim(claim);
  if (!url) throw new RepositoryError("repo_config_unsafe");
  try {
    await repositoryGit(
      repositoryPath(claim.id),
      [
        "push",
        "--dry-run",
        "--porcelain",
        "--",
        url,
        `${oid}:refs/heads/taube/run-${claim.sessionId}`,
      ],
      { signal, transfer: true },
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (
      !(error instanceof RepositoryError) ||
      error.failure.code !== "repo_prepare_failed"
    )
      throw error;
    throw new RepositoryError(
      "repo_push_preflight_failed",
      error.code,
      error.stderr,
    );
  }
}

export async function committerIdentity(claim: RepositoryClaim) {
  const cwd = repositoryPath(claim.id);
  try {
    const identity = await Promise.all(
      ["user.name", "user.email"].map((key) =>
        repositoryGit(cwd, ["config", "--get", key]),
      ),
    );
    return identity.every((value) => value.trim()) ? "configured" : "missing";
  } catch (error) {
    if (
      error instanceof RepositoryError &&
      error.code === 1 &&
      error.failure.code === "repo_prepare_failed"
    )
      return "missing";
    return "unknown";
  }
}
