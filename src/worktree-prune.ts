import { isAbsolute, relative, sep } from "node:path";
import { ownerProcessesVisible, type StoredSession } from "./sessions.ts";
import {
  changes,
  entries,
  git,
  mainRoot,
  optionalGit,
  ownsWorktree,
  type Worktree,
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
  if (session.status === "running") return true;
  if (session.failure?.code !== "owner_lost") return false;
  const adapter = session.adapterProcess;
  if (adapter === null) return false;
  if (!adapter || adapter === "starting") return true;
  if (!(await ownerProcessesVisible(owner))) return true;
  if (
    !Number.isSafeInteger(adapter.pid) ||
    adapter.pid < 1 ||
    !Number.isSafeInteger(adapter.pgid) ||
    adapter.pgid < 1
  )
    return true;
  try {
    process.kill(process.platform === "win32" ? adapter.pid : -adapter.pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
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
  keptSessions?: { sessionId: string; reason: "worktree" }[];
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
export async function pruneWorktree(
  tree: Worktree,
  sessionId: string,
  options: { apply: boolean; explicit: boolean; discard?: boolean },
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
    if (!(await ownsWorktree(tree))) {
      if (options.explicit)
        throw new Error(`Worktree ${path} belongs to another dispatch.`);
      return keep("missing");
    }
    for (const entry of await blockers()) {
      if (!usesPath(entry, path) || !(await active(entry))) continue;
      if (options.explicit)
        throw new Error(
          `Worktree ${path} is in use by session ${entry.session.id}.`,
        );
      return keep("active");
    }
    const root = mainRoot(tree),
      ref = `refs/heads/${branch}`;
    const head = (
      await optionalGit(path, 1, "symbolic-ref", "-q", "HEAD")
    )?.trim();
    const tip = (
      await optionalGit(root, 1, "rev-parse", "--verify", "--quiet", ref)
    )?.trim();
    if (options.explicit) {
      report.base = base;
      report.changes = await changes(tree);
      if (!head && !options.discard) {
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
      if (options.discard) {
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
    } else {
      if (await git(path, "status", "--porcelain", "--untracked-files=all"))
        return keep("uncommitted");
      if (head !== ref) return keep("detached");
      if (tip !== base) return keep("commits");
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
    function retain(reason: "moved" | "checked-out") {
      report.keptBranches ??= [];
      report.keptBranches.push({ sessionId, branch, reason });
      return false;
    }
    const checkedOut = async () =>
      (await entries(root)).some((entry) => entry.includes(`branch ${ref}`));
    if (await checkedOut()) return retain("checked-out");
    if (options.discard) {
      try {
        await git(root, "branch", "-D", "--", branch);
      } catch (error) {
        if (await checkedOut()) return retain("checked-out");
        throw error;
      }
    } else {
      if (tip !== base) return retain("moved");
      try {
        await git(root, "update-ref", "-d", ref, base);
      } catch (error) {
        if (
          (
            await optionalGit(root, 1, "rev-parse", "--verify", "--quiet", ref)
          )?.trim() !== base
        )
          return retain("moved");
        throw error;
      }
      if (await checkedOut()) {
        try {
          await git(root, "update-ref", ref, base, "");
        } catch (error) {
          if (
            (await optionalGit(
              root,
              1,
              "show-ref",
              "--verify",
              "--quiet",
              ref,
            )) === undefined
          )
            throw error;
        }
        return retain("checked-out");
      }
    }
    return false;
  });
}
