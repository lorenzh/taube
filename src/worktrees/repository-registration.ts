import { lstat } from "node:fs/promises";
import type { Worktree } from "../contract.ts";
import {
  createWorktree,
  git,
  optionalGit,
  ownsWorktree,
  withWorktreeLock,
} from "../worktree.ts";
import { RepositoryError } from "./repository-git.ts";
import {
  finishClaim,
  type RepositoryClaim,
  repositoryPath,
  verifyClaim,
} from "./repository-owner.ts";

export type Preparation = {
  tree: Worktree;
  claim: RepositoryClaim;
  identity?: string;
};
async function identity(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isDirectory()) throw new RepositoryError("repo_config_unsafe");
  return [entry.dev, entry.ino, entry.birthtimeNs].join(":");
}
export async function createManaged(preparation: Preparation) {
  const { tree, claim } = preparation;
  await verifyClaim(claim);
  await createWorktree(tree, repositoryPath(claim.id));
  preparation.identity = await identity(tree.path);
  await verifyClaim(claim);
}
async function unchanged(tree: Worktree, created: string) {
  if (
    (await identity(tree.path)) !== created ||
    !(await ownsWorktree(tree, true))
  )
    return false;
  if ((await git(tree.path, "rev-parse", "HEAD")).trim() !== tree.base)
    return false;
  return !(await git(
    tree.path,
    "status",
    "--porcelain",
    "--ignored",
    "--untracked-files=all",
  ));
}
// An uncertain operation leaves the claim and checkout for inspection.
// Never force-remove or remove the shared worktree directory.
export async function rollbackPreparation({
  tree,
  claim,
  identity: created,
}: Preparation) {
  await verifyClaim(claim);
  const common = repositoryPath(claim.id);
  await withWorktreeLock(tree.path, async () => {
    const branch = `refs/heads/${tree.branch}`;
    if (created) {
      if (!(await unchanged(tree, created)))
        throw new RepositoryError("repo_config_unsafe");
      await verifyClaim(claim);
      await git(common, "worktree", "remove", "--", tree.path);
      await git(common, "update-ref", "-d", branch, tree.base);
    } else if (
      (await optionalGit(
        common,
        1,
        "show-ref",
        "--verify",
        "--quiet",
        branch,
      )) !== undefined
    ) {
      throw new RepositoryError("repo_config_unsafe");
    }
    if (claim.kind === "prepare") {
      const ref = `refs/taube/base/${claim.sessionId}`;
      await git(common, "update-ref", "-d", ref, tree.base);
    }
  });
  await finishClaim(claim);
}
