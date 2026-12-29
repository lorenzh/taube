import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import {
  adapterIsGone,
  findSessionByRequestId,
  isActive,
  listSessions,
  ownerState,
  readCurrentSessionState,
  sessionRecordPath,
} from "./sessions.ts";
import {
  reconcileClaim,
  recordClaim,
  verifiedCreator,
  type WorktreeClaim,
} from "./workflow-claims.ts";
import type { WorkflowAttempt } from "./workflow-dispatch.ts";
import { replay, type WorkflowJournal } from "./workflow-journal.ts";
import {
  createCheckout,
  git,
  optionalGit,
  planCheckout,
  validWorktreeName,
  verifyCheckout,
  withWorktreeLock,
} from "./worktree.ts";

type Placement = Omit<WorktreeClaim, "requestId">;
type Checkout = {
  tree: Pick<WorktreeClaim, "base" | "path" | "branch">;
  cwd: string;
  common: string;
};
export class WorkflowTrees {
  readonly journal: WorkflowJournal;
  readonly checkout: Checkout;
  readonly placements = new Map<string, Placement>();
  readonly snapshots = new Map<string, string>();
  constructor(journal: WorkflowJournal, checkout: Checkout) {
    this.journal = journal;
    this.checkout = checkout;
    for (const e of replay(journal.manifest.runId).events) {
      if (!e.path) continue;
      if (
        ["worktree_planned", "worktree_claimed", "worktree_bound"].includes(
          e.type,
        )
      ) {
        const { runId, step, base, branch, path, relativeCwd } =
          e.data as Placement;
        this.placements.set(e.path, {
          runId,
          step,
          base,
          branch,
          path,
          relativeCwd,
        });
      }
      if (e.type === "spread_snapshot")
        this.snapshots.set(e.path, String(e.data.base));
    }
  }
  static async create(journal: WorkflowJournal, cwd: string) {
    const { runId } = journal.manifest;
    const owner = { kind: "run" as const, runId };
    const checkout = await planCheckout(cwd, runId);
    const { tree, common } = checkout;
    await withWorktreeLock(tree.path, async () => {
      await createCheckout(tree, common, owner);
      journal.append("run_worktree", null, {
        path: tree.path,
        branch: tree.branch,
        base: tree.base,
        relativeCwd: relative(tree.path, checkout.cwd),
        owner,
      });
    });
    return new WorkflowTrees(journal, checkout);
  }
  static async reopen(journal: WorkflowJournal) {
    const { runId } = journal.manifest;
    const saved = replay(runId).events.find(
      (e) => e.type === "run_worktree",
    )?.data;
    if (!saved) throw Error("Missing run worktree identity.");
    const tree = {
      path: String(saved.path),
      branch: String(saved.branch),
      base: String(saved.base),
    };
    if (tree.branch !== `taube/${runId}` || basename(tree.path) !== runId)
      throw Error("Run checkout identity changed.");
    return withWorktreeLock(tree.path, async () => {
      const cwd = join(tree.path, String(saved.relativeCwd));
      await verifyCheckout(cwd, { ...tree, owner: { kind: "run", runId } });
      const common = (
        await git(
          cwd,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        )
      ).trimEnd();
      return new WorkflowTrees(journal, { tree, cwd, common });
    });
  }
  runIdentity() {
    const { path, base, branch } = this.checkout.tree;
    return {
      path,
      base,
      branch,
      owner: { kind: "run" as const, runId: this.journal.manifest.runId },
    };
  }
  async snapshot(path: string, step: string) {
    const prior = this.snapshots.get(path);
    if (prior) return prior;
    const { tree } = this.checkout;
    return withWorktreeLock(tree.path, async () => {
      await verifyCheckout(tree.path, this.runIdentity());
      await git(tree.path, "add", "-A");
      if (
        (await optionalGit(tree.path, 1, "diff", "--cached", "--quiet")) ===
        undefined
      )
        await git(tree.path, "commit", "-m", `taube: state before ${step}`);
      const base = (await git(tree.path, "rev-parse", "HEAD")).trim();
      this.journal.append("spread_snapshot", path, { base });
      this.snapshots.set(path, base);
      return base;
    });
  }
  async plan(step: string, base: string) {
    if (this.placements.has(step)) return;
    const runId = this.journal.manifest.runId;
    const short = step.replace(/\[(\d+)\]$/, ".$1");
    const simple = `${runId}.${short}`;
    const name = (await validWorktreeName(this.checkout.cwd, simple))
      ? simple
      : `${runId}-${createHash("sha256").update(step).digest("hex")}`;
    const { tree, cwd } = this.checkout;
    const placement = {
      runId,
      step,
      base,
      branch: `taube/${name}`,
      path: join(dirname(tree.path), name),
      relativeCwd: relative(tree.path, cwd),
    };
    this.journal.append("worktree_planned", step, placement);
    this.placements.set(step, placement);
  }
  value(step: string) {
    const p = this.placements.get(step);
    return p ? { path: p.path, branch: p.branch } : null;
  }
  async checkPending(pending: Map<string, { conv?: { sessionId: string } }>) {
    for (const [path, action] of pending) {
      await this.place(path, { sessionId: action.conv?.sessionId }, true);
    }
  }
  async place(step: string, turn: Partial<WorkflowAttempt>, inspect = false) {
    const p = this.placements.get(step);
    if (!p) {
      turn.expectedTree = this.runIdentity();
      return;
    }
    await withWorktreeLock(p.path, async () => {
      const { events } = replay(p.runId);
      const old = events.findLast(
        (e) => e.type === "worktree_claimed" && e.path === step,
      );
      if (old) {
        const claim = { ...p, requestId: String(old.data.requestId) };
        const sessions = await listSessions();
        const binding = await reconcileClaim(
          this.journal,
          claim,
          sessions,
          inspect,
        );
        const session = findSessionByRequestId(
          sessions,
          claim.requestId,
          p.runId,
        );
        if (
          binding &&
          (await verifiedCreator(claim, session)) === binding.creatorSessionId
        ) {
          turn.cwd = await mappedCwd(p);
          turn.expectedTree = {
            path: p.path,
            branch: p.branch,
            base: p.base,
            owner: { rootSessionId: binding.creatorSessionId },
          };
          return;
        }
        await refuseRemainingMarker(
          this.checkout.common,
          p.path,
          binding?.creatorSessionId ?? session?.id,
        );
        const finished = events.some(
          (e) =>
            e.type === "dispatch_finished" &&
            e.data.requestId === claim.requestId &&
            ["completed", "failed", "interrupted"].includes(
              String(e.data.status),
            ),
        );
        if (
          await unresolvedOpening(
            session,
            finished,
            events.some(
              (e) =>
                e.type === "dispatch_started" &&
                e.data.requestId === claim.requestId,
            ),
          )
        )
          throw Error("Worktree opening attempt is active or unknown.");
      }
      await this.newPlacement(p, turn, inspect);
    });
  }
  private async newPlacement(
    p: Placement,
    turn: Partial<WorkflowAttempt>,
    inspect: boolean,
  ) {
    // #152 rejects every existing path, Git registration or branch.
    const planned = await planCheckout(
      this.checkout.cwd,
      basename(p.path),
      p.base,
    );
    if (
      planned.tree.path !== p.path ||
      planned.cwd !== join(p.path, p.relativeCwd)
    )
      throw Error("Workflow checkout no longer matches its placement.");
    if (turn.sessionId) throw Error("Correction worktree is missing.");
    if (inspect) return;
    if (!turn.requestId) throw Error("Missing worktree request ID.");
    turn.claim = { ...p, requestId: turn.requestId };
    recordClaim(this.journal, turn.claim);
    turn.worktree = basename(p.path);
    turn.base = p.base;
  }
  async confirm(step: string, turn: WorkflowAttempt, required: boolean) {
    const p = this.placements.get(step);
    if (!p || !turn.worktree) return;
    const bound = await withWorktreeLock(p.path, async () =>
      reconcileClaim(
        this.journal,
        { ...p, requestId: turn.requestId },
        await listSessions(),
      ),
    );
    if (!bound && required)
      throw Error("Unable to confirm worktree ownership.");
    if (bound) turn.cwd = await mappedCwd(p);
  }
}
// An interrupted or damaged Git registration can leave its administrative
// marker behind even when worktree list no longer reports the path.
async function refuseRemainingMarker(
  common: string,
  path: string,
  creator: string | undefined,
) {
  const dir = join(common, "worktrees");
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const admin = join(dir, entry.name);
    const marker = await optionalFile(join(admin, "taube.json"));
    if (marker === undefined) continue;
    const gitdir = await optionalFile(join(admin, "gitdir"));
    const name = basename(path);
    if (
      gitdir?.trimEnd() === join(path, ".git") ||
      entry.name === name ||
      (creator && JSON.parse(marker).rootSessionId === creator)
    )
      throw Error(
        "Workflow worktree marker still exists and ownership does not match.",
      );
  }
}
async function optionalFile(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
}
async function mappedCwd(p: Placement) {
  const path = join(p.path, p.relativeCwd);
  if ((await realpath(path)) !== path) throw Error("Worktree cwd changed.");
  return path;
}
async function unresolvedOpening(
  session: Awaited<ReturnType<typeof listSessions>>[number] | undefined,
  finished: boolean,
  started: boolean,
) {
  if (!session) return started && !finished;
  if (isActive(session.status)) return true;
  if (session.failure?.code !== "owner_lost") return false;
  const record = await readCurrentSessionState(sessionRecordPath(session));
  return (
    (await ownerState(record.owner)) !== "dead" ||
    !(await adapterIsGone(record.owner, session.adapterProcess))
  );
}
