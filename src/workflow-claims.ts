import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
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
  inspect = false,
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
  const creatorSessionId = await verifiedCreator(claim, session);
  if (!creatorSessionId) return null;
  const binding = { ...claim, creatorSessionId };
  if (!inspect) writer.append("worktree_bound", claim.step, binding);
  return binding;
}

// Called by the opening dispatcher inside the destination tree lock.
export function verifyOpening(
  claim: WorktreeClaim,
  tree: { path: string; branch: string; base: string },
  cwd: string,
) {
  const events = replay(claim.runId).events;
  const latest = events.findLast(
    (e) => e.type === "worktree_claimed" && e.path === claim.step,
  );
  if (
    latest?.data.requestId !== claim.requestId ||
    !claimRecords(events, claim).intent ||
    tree.path !== claim.path ||
    tree.base !== claim.base ||
    tree.branch !== claim.branch ||
    relative(tree.path, cwd) !== claim.relativeCwd
  )
    throw Error("Workflow opening no longer matches its worktree intent.");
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

export async function verifiedCreator(
  claim: WorktreeClaim,
  session: SessionRecord | undefined,
) {
  const tree = session?.worktree;
  if (!session || !tree || tree.rootSessionId !== session.id) return undefined;
  if (
    tree.path !== claim.path ||
    tree.branch !== claim.branch ||
    tree.base !== claim.base
  )
    return undefined;
  if (!(await ownsWorktree(tree, true))) return undefined;
  if (
    (await git(tree.path, "symbolic-ref", "-q", "HEAD")).trimEnd() !==
    `refs/heads/${tree.branch}`
  )
    return undefined;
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
    return undefined;
  const admin = (
    await git(tree.path, "rev-parse", "--absolute-git-dir")
  ).trimEnd();
  const marker = JSON.parse(await readFile(join(admin, "taube.json"), "utf8"));
  if (marker.base !== tree.base || marker.rootSessionId !== session.id)
    return undefined;
  return session.id;
}
