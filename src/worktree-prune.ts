import { isAbsolute, relative, sep } from "node:path";
import type { Worktree } from "./contract.ts";
import { holdsSlot } from "./session-queue.ts";
import { adapterIsGone, isActive, type StoredSession } from "./sessions.ts";
import {
  changes,
  entries,
  git,
  mainRoot,
  optionalGit,
  ownsWorktree,
  withWorktreeLock,
} from "./worktree.ts";
export function usesPath(record: StoredSession, path: string) {
  const child = relative(path, record.session.cwd);
  return (
    record.session.worktree?.path === path ||
    (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`))
  );
}
export async function active(record: StoredSession) {
  const { session, owner } = record;
  if (isActive(session.status) || (await holdsSlot(session.id))) return true;
  if (session.failure?.code !== "owner_lost") return false;
  return !(await adapterIsGone(owner, session.adapterProcess));
}
type Reason = "missing" | "active" | "uncommitted" | "detached" | "commits";
export type CleanupReport = {
  keptWorktrees?: {
    sessionId: string;
    path: string;
    branch: string;
    reason: Reason;
  }[];
  keptBranches?: {
    sessionId: string;
    branch: string;
    reason: "moved" | "checked-out";
  }[];
  keptSessions?: { sessionId: string; reason: "worktree" | "slot" }[];
  selectedWorktrees?: {
    sessionId: string;
    path: string;
    branch: string;
    base: string;
  }[];
  base?: string;
  changes?: Awaited<ReturnType<typeof changes>>;
  commits?: string[];
};
type PruneOptions = { apply: boolean; explicit: boolean; discard?: boolean };
type PruneContext = {
  tree: Worktree;
  options: PruneOptions;
  report: CleanupReport;
  root: string;
  ref: string;
  head: string | undefined;
  tip: string | undefined;
};

export async function pruneWorktree(
  tree: Worktree,
  sessionId: string,
  options: PruneOptions,
  report: CleanupReport,
  blockers: () => Promise<StoredSession[]>,
) {
  const { path, branch, base } = tree;
  return withWorktreeLock(path, async () => {
    function keep(reason: Reason) {
      report.keptWorktrees ??= [];
      report.keptWorktrees.push({ sessionId, path, branch, reason });
      return reason !== "missing";
    }
    const blocked = await blockedReason(tree, options, blockers);
    if (blocked) return keep(blocked);
    const root = mainRoot(tree),
      ref = `refs/heads/${branch}`;
    const head = (
      await optionalGit(path, 1, "symbolic-ref", "-q", "HEAD")
    )?.trim();
    const tip = (
      await optionalGit(root, 1, "rev-parse", "--verify", "--quiet", ref)
    )?.trim();
    const context = { tree, options, report, root, ref, head, tip };
    if (options.explicit) await inspectExplicit(context);
    else {
      const reason = await uncleanReason(context);
      if (reason) return keep(reason);
      report.selectedWorktrees ??= [];
      report.selectedWorktrees.push({ sessionId, path, branch, base });
    }
    if (!options.apply) return false;
    await git(
      root,
      "worktree",
      "remove",
      ...(options.explicit ? ["--force"] : []),
      path,
    );
    if (!tip) return false;
    const retained = await removeBranch(context);
    if (retained) {
      report.keptBranches ??= [];
      report.keptBranches.push({ sessionId, branch, reason: retained });
    }
    return false;
  });
}

async function blockedReason(
  tree: Worktree,
  options: PruneOptions,
  blockers: () => Promise<StoredSession[]>,
): Promise<"missing" | "active" | undefined> {
  const { path } = tree;
  if (!(await ownsWorktree(tree))) {
    if (options.explicit)
      throw new Error(`Worktree ${path} belongs to another dispatch.`);
    return "missing";
  }
  for (const entry of await blockers()) {
    if (!usesPath(entry, path) || !(await active(entry))) continue;
    if (options.explicit)
      throw new Error(
        `Worktree ${path} is in use by session ${entry.session.id}.`,
      );
    return "active";
  }
}

async function inspectExplicit({
  tree,
  options,
  report,
  root,
  ref,
  head,
  tip,
}: PruneContext) {
  const { path, base } = tree;
  report.base = base;
  report.changes = await changes(tree);
  if (!head && !options.discard) await checkDetachedCommits(path, ref);
  if (!options.discard) return;
  const logs = tip
    ? [await git(root, "log", "--oneline", `${base}..${ref}`)]
    : [];
  if (!head)
    logs.push(
      await git(
        path,
        "log",
        "--oneline",
        "HEAD",
        "--not",
        "--branches",
        "--tags",
      ),
    );
  report.commits = logs.join("\n").split("\n").filter(Boolean);
}

async function checkDetachedCommits(path: string, ref: string) {
  const refs = (
    await git(
      path,
      "for-each-ref",
      "--format=%(refname)",
      "--contains",
      "HEAD",
      "refs/heads",
      "refs/tags",
    )
  )
    .trim()
    .split("\n");
  if (!refs.some((name) => name && name !== ref))
    throw new Error(
      `Worktree ${path} has a detached HEAD with commits on no branch; pass --discard-commits to remove it.`,
    );
}

async function uncleanReason({ tree, ref, head, tip }: PruneContext) {
  if (await git(tree.path, "status", "--porcelain", "--untracked-files=all"))
    return "uncommitted";
  if (head !== ref) return "detached";
  if (tip !== tree.base) return "commits";
}

type BranchReason = "moved" | "checked-out";

async function removeBranch(
  context: PruneContext,
): Promise<BranchReason | undefined> {
  const { root, ref } = context;
  const checkedOut = async () =>
    (await entries(root)).some((entry) => entry.includes(`branch ${ref}`));
  if (await checkedOut()) return "checked-out";
  if (context.options.discard) {
    try {
      await git(root, "branch", "-D", "--", context.tree.branch);
    } catch (error) {
      if (await checkedOut()) return "checked-out";
      throw error;
    }
    return;
  }
  return removeUnmovedBranch(context, checkedOut);
}

async function removeUnmovedBranch(
  { tree, root, ref, tip }: PruneContext,
  checkedOut: () => Promise<boolean>,
): Promise<BranchReason | undefined> {
  const { base } = tree;
  if (tip !== base) return "moved";
  try {
    await git(root, "update-ref", "-d", ref, base);
  } catch (error) {
    if (
      (
        await optionalGit(root, 1, "rev-parse", "--verify", "--quiet", ref)
      )?.trim() !== base
    )
      return "moved";
    throw error;
  }
  if (!(await checkedOut())) return;
  try {
    await git(root, "update-ref", ref, base, "");
  } catch (error) {
    if (
      (await optionalGit(root, 1, "show-ref", "--verify", "--quiet", ref)) ===
      undefined
    )
      throw error;
  }
  return "checked-out";
}
