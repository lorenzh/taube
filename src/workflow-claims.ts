import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRecord } from "./contract.ts";
import { findSessionByRequestId } from "./sessions.ts";
import {
  replay,
  type WorkflowEvent,
  type WorkflowJournal,
} from "./workflow-journal.ts";
import { git, optionalGit, ownsWorktree } from "./worktree.ts";

export type WorktreeClaim = {
  runId: string;
  step: string;
  requestId: string;
  path: string;
  branch: string;
  base: string;
  relativeCwd: string;
};
export function recordClaim(writer: WorkflowJournal, claim: WorktreeClaim) {
  if (claim.runId !== writer.manifest.runId)
    throw Error("Claim belongs to another run.");
  writer.append("worktree_claimed", claim.step, claim);
}
// The caller holds the workflow writer lock. An unresolved intent protects the
// tree from pruning and cannot by itself authorize a retry to use that cwd.
export async function reconcileClaim(
  writer: WorkflowJournal,
  claim: WorktreeClaim,
  sessions: SessionRecord[],
) {
  if (claim.runId !== writer.manifest.runId)
    throw Error("Claim belongs to another run.");
  const prior = claimRecords(replay(writer.manifest.runId).events, claim);
  if (!prior.intent) throw Error("Missing matching worktree intent.");
  if (prior.binding)
    return {
      ...claim,
      creatorSessionId: String(prior.binding.data.creatorSessionId),
    };
  const session = findSessionByRequestId(
    sessions,
    claim.requestId,
    claim.runId,
  );
  const tree = session?.worktree;
  if (!session || !tree || tree.rootSessionId !== session.id) return null;
  if (
    tree.path !== claim.path ||
    tree.branch !== claim.branch ||
    tree.base !== claim.base
  )
    return null;
  if (!(await ownsWorktree(tree, true))) return null;
  if (
    (await optionalGit(
      tree.path,
      1,
      "merge-base",
      "--is-ancestor",
      tree.base,
      `refs/heads/${tree.branch}`,
    )) === undefined
  )
    return null;
  const admin = (
    await git(tree.path, "rev-parse", "--absolute-git-dir")
  ).trimEnd();
  const marker = JSON.parse(await readFile(join(admin, "taube.json"), "utf8"));
  if (marker.base !== tree.base || marker.rootSessionId !== session.id)
    return null;
  const binding = { ...claim, creatorSessionId: session.id };
  writer.append("worktree_bound", claim.step, binding);
  return binding;
}

export function claimRecords(history: WorkflowEvent[], claim: WorktreeClaim) {
  const events = history.filter(
    (e) => e.data.requestId === claim.requestId && e.path === claim.step,
  );
  const intent = events.find((e) => e.type === "worktree_claimed");
  if (
    intent &&
    !Object.entries(claim).every(([key, v]) => intent.data[key] === v)
  )
    throw Error("Worktree intent mismatch.");
  return {
    intent,
    owner: intent ? { kind: "run" as const, runId: claim.runId } : null,
    binding: events.find((e) => e.type === "worktree_bound"),
  };
}
