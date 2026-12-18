import { readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import type { Worktree } from "./contract.ts";
import { DispatchError } from "./dispatch-error.ts";
import { holdsSlot } from "./session-queue.ts";
import {
  adapterIsGone,
  isActive,
  ownerState,
  type StoredSession,
} from "./sessions.ts";
import { replay, runsDirectory } from "./workflow-journal.ts";
import {
  changes,
  entries,
  git,
  mainRoot,
  optionalGit,
  ownsWorktree,
  withWorktreeLock,
} from "./worktree.ts";
import { managedPath } from "./worktrees/repository-git.ts";
import { verifyManagedCheckout } from "./worktrees/repository-operation.ts";
import { withRepositoryLock } from "./worktrees/repository-state.ts";

export async function usesPath(record: StoredSession, path: string) {
  let cwd = record.session.cwd;
  try {
    cwd = await realpath(cwd);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const child = relative(path, cwd);
  return (
    record.session.worktree?.path === path ||
    (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`))
  );
}
export async function active(record: StoredSession) {
  const { session, owner } = record;
  if (isActive(session.status) || (await holdsSlot(session.id))) return true;
  if (session.failure?.code !== "owner_lost") return false;
  return (
    (await ownerState(owner)) === "unknown" ||
    !(await adapterIsGone(owner, session.adapterProcess))
  );
}
type Reason =
  | "claimed"
  | "missing"
  | "active"
  | "detached"
  | "commits"
  | "unverified";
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
    reason: BranchReason;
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
  function keep(reason: Reason) {
    report.keptWorktrees ??= [];
    report.keptWorktrees.push({ sessionId, path, branch, reason });
    return reason !== "missing";
  }
  const prune = (common?: string) =>
    withWorktreeLock(path, async () => {
      if (common) await verifyManagedCheckout(common, tree);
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
      return applyWorktreePrune(context, sessionId);
    });
  const common = managedPath(path);
  if (!common) return prune();
  try {
    return await withRepositoryLock(
      basename(common),
      () => prune(common),
      false,
    );
  } catch (error) {
    if (
      error instanceof DispatchError &&
      [
        "repo_prepare_failed",
        "repo_config_unsafe",
        "receiver_home_unverified",
      ].includes(error.failure.code)
    )
      return keep("unverified");
    throw error;
  }
}

async function applyWorktreePrune(context: PruneContext, sessionId: string) {
  const {
    tree: { path, branch },
    options,
    report,
    root,
    tip,
  } = context;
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
}

async function blockedReason(
  tree: Worktree,
  options: PruneOptions,
  blockers: () => Promise<StoredSession[]>,
): Promise<"claimed" | "missing" | "active" | undefined> {
  const { path } = tree;
  if (await claimedPath(path)) {
    if (options.explicit)
      throw Error(`Worktree ${path} is claimed by a workflow.`);
    return "claimed";
  }
  if (!(await ownsWorktree(tree))) {
    if (options.explicit)
      throw new Error(`Worktree ${path} belongs to another dispatch.`);
    return "missing";
  }
  for (const entry of await blockers()) {
    if (!(await usesPath(entry, path)) || !(await active(entry))) continue;
    if (options.explicit)
      throw new Error(
        `Worktree ${path} is in use by session ${entry.session.id}.`,
      );
    return "active";
  }
}

export async function claimedPath(path: string, exceptRun?: string) {
  let runs: string[];
  try {
    runs = await readdir(runsDirectory());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  for (const id of runs) {
    if (id === exceptRun) continue;
    if (!/^wf-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) continue;
    if (
      replay(id).events.some(
        (e) =>
          ["run_worktree", "worktree_claimed"].includes(e.type) &&
          typeof e.data.path === "string" &&
          (e.data.path === path ||
            (!!exceptRun &&
              (e.data.path.startsWith(path + sep) ||
                path.startsWith(e.data.path + sep)))),
      )
    )
      return true;
  }
  return false;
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
  // Remote fetches can leave the recorded base ref available only on origin.
  report.changes = await changes(tree, { allowMissingBaseRef: true });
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
    return "commits";
  if (head !== ref) return "detached";
  if (tip !== tree.base) return "commits";
}

type BranchReason = "at-base" | "moved" | "checked-out";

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
  if (context.options.explicit) {
    const tip = (
      await optionalGit(root, 1, "rev-parse", "--verify", "--quiet", ref)
    )?.trim();
    if (tip) return tip === context.tree.base ? "at-base" : "moved";
    return;
  }
  return removeUnmovedBranch(context, checkedOut);
}

export async function deleteBaseBranch(
  tree: Pick<Worktree, "path" | "branch" | "base">,
) {
  const root = mainRoot(tree);
  const ref = `refs/heads/${tree.branch}`;
  const checkedOut = async () =>
    (await entries(root)).some((entry) => entry.includes(`branch ${ref}`));
  if (await checkedOut()) return;
  return removeUnmovedBranch({ tree, root, ref, tip: tree.base }, checkedOut);
}
async function removeUnmovedBranch(
  {
    tree,
    root,
    ref,
    tip,
  }: {
    tree: Pick<Worktree, "path" | "branch" | "base">;
    root: string;
    ref: string;
    tip: string | undefined;
  },
  checkedOut: () => Promise<boolean>,
): Promise<BranchReason | undefined> {
  const { base } = tree;
  if (tip !== base) return "moved";
  try {
    await git(
      root,
      "update-ref",
      ...(managedPath(root) ? ["--no-deref"] : []),
      "-d",
      ref,
      base,
    );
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
    await git(
      root,
      "update-ref",
      ...(managedPath(root) ? ["--no-deref"] : []),
      ref,
      base,
      "",
    );
  } catch (error) {
    if (
      (await optionalGit(root, 1, "show-ref", "--verify", "--quiet", ref)) ===
      undefined
    )
      throw error;
  }
  return "checked-out";
}
