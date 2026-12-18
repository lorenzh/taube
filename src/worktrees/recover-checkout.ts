// An unstarted winner can create its recorded checkout only from its original Git store.
import { lstat, realpath, stat } from "node:fs/promises";
import type { Worktree } from "../contract.ts";
import {
  createWorktree,
  git,
  listedWorktree,
  mainRoot,
  optionalGit,
  ownsWorktree,
  verifyCheckout,
  withWorktreeLock,
} from "../worktree.ts";

export async function checkoutStore(common: string) {
  const resolved = await realpath(common);
  const info = await stat(resolved, { bigint: true });
  return {
    common: resolved,
    device: String(info.dev),
    inode: String(info.ino),
  };
}

async function absentCheckout(tree: Worktree) {
  const path = await lstat(tree.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const root = mainRoot(tree);
  const listed = await listedWorktree(tree.path);
  const lines = (
    await git(root, "worktree", "list", "--porcelain", "-z")
  ).split("\0");
  return (
    !path &&
    !listed.some((name) => lines.includes(name)) &&
    (await optionalGit(
      root,
      1,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${tree.branch}`,
    )) === undefined
  );
}

async function matchesStore(
  tree: Worktree,
  store: Awaited<ReturnType<typeof checkoutStore>>,
) {
  const common = (
    await git(
      mainRoot(tree),
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    )
  ).trim();
  const current = await checkoutStore(common);
  return (
    current.common === store.common &&
    current.device === store.device &&
    current.inode === store.inode
  );
}

export async function recoverCheckout(
  tree: Worktree,
  store: Awaited<ReturnType<typeof checkoutStore>> | undefined,
  begin?: () => Promise<void>,
) {
  return withWorktreeLock(tree.path, async () => {
    if (store && !(await matchesStore(tree, store))) return false;
    if (!(await ownsWorktree(tree, true))) {
      if (!begin || !store || !(await absentCheckout(tree))) return false;
      await begin();
      await createWorktree(tree, store.common);
    }
    await verifyCheckout(tree.path, {
      ...tree,
      owner: { rootSessionId: tree.rootSessionId },
    });
    return (await git(tree.path, "rev-parse", "HEAD")).trim() === tree.base;
  });
}
