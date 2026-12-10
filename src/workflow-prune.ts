import { randomUUID } from "node:crypto";
import {
  lstat,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SessionRecord } from "./contract.ts";
import { withFileLock } from "./session-lease.ts";
import {
  listSessions,
  ownerState,
  publishJson,
  readCurrentSessionState,
  sessionRecordPath,
} from "./sessions.ts";
import {
  claimRecords,
  verifiedCreator,
  type WorktreeClaim,
} from "./workflow-claims.ts";
import { scopedManifests } from "./workflow-commands.ts";
import {
  checkedHistory,
  lockedRun,
  readManifest,
  runDirectory,
  runsDirectory,
  type WorkflowEvent,
} from "./workflow-journal.ts";
import {
  type CheckoutIdentity,
  entries,
  git,
  mainRoot,
  optionalGit,
  verifyCheckout,
  withWorktreeLock,
} from "./worktree.ts";
import {
  active,
  claimedPath,
  deleteBaseBranch,
  usesPath,
} from "./worktree-prune.ts";

type Options = { dispatcher: string | null; apply: boolean };
type Candidate = {
  id: string;
  epoch: number;
  seq: number;
  at: string;
  bytes: number;
};
type Report = {
  selectedRunIds?: string[];
  deletedRunIds?: string[];
  failedIds: string[];
};

async function size(id: string) {
  const dir = runDirectory(id);
  if ((await realpath(dir)) !== dir) throw Error("Workflow directory changed.");
  let bytes = 0;
  for (const name of await readdir(dir)) {
    const file = await lstat(join(dir, name)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!file) continue;
    if (!file.isFile()) throw Error("Unexpected workflow directory entry.");
    bytes += file.size;
  }
  return bytes;
}

function treeIdentity(event: WorkflowEvent, owner: CheckoutIdentity["owner"]) {
  const { path, branch, base } = event.data;
  if (
    typeof path !== "string" ||
    typeof base !== "string" ||
    branch !== `taube/${basename(path)}` ||
    basename(dirname(path)) !== ".worktrees"
  )
    throw Error("Invalid workflow checkout identity.");
  return { path, branch: String(branch), base, owner };
}

async function ownedTree(
  event: WorkflowEvent,
  history: WorkflowEvent[],
  sessions: SessionRecord[],
) {
  if (event.type === "run_worktree") {
    if (basename(String(event.data.path)) !== event.runId) return;
    return treeIdentity(event, { kind: "run", runId: event.runId });
  }
  const claim = event.data as WorktreeClaim;
  if (claim.runId !== event.runId || claim.step !== event.path) return;
  const { binding } = claimRecords(history, claim);
  const creator = sessions.find(
    (s) =>
      s.id === binding?.data.creatorSessionId &&
      s.requestId === claim.requestId &&
      s.dispatcher === claim.runId,
  );
  if (!creator || !(await verifiedCreator(claim, creator))) return;
  return treeIdentity(event, { rootSessionId: creator.id });
}

async function dependent(
  id: string,
  paths: string[],
  sessions: SessionRecord[],
) {
  for (const session of sessions) {
    const record = await readCurrentSessionState(sessionRecordPath(session));
    if (!(await active(record)) && (await ownerState(record.owner)) === "dead")
      continue;
    if (session.workflow?.runId === id || session.dispatcher === id)
      return true;
    for (const path of paths) if (await usesPath(record, path)) return true;
  }
  return false;
}

async function inspectTree(
  event: WorkflowEvent,
  history: WorkflowEvent[],
  sessions: SessionRecord[],
) {
  const tree = await ownedTree(event, history, sessions);
  if (
    !tree ||
    (await realpath(tree.path)) !== tree.path ||
    (await claimedPath(tree.path, event.runId))
  )
    return;
  await verifyCheckout(tree.path, tree);
  if ((await git(tree.path, "rev-parse", "HEAD")).trim() !== tree.base) return;
  if (await git(tree.path, "status", "--porcelain", "--untracked-files=all"))
    return;
  return tree;
}

async function withTreeLocks<T>(
  paths: string[],
  index: number,
  work: () => Promise<T>,
): Promise<T> {
  if (index === paths.length) return work();
  return withWorktreeLock(paths[index], () =>
    withTreeLocks(paths, index + 1, work),
  );
}

async function retirement(
  row: Candidate,
): Promise<Map<string, CheckoutIdentity>> {
  const file = join(runDirectory(row.id), "pruning.json");
  const raw = await readFile(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!raw) return new Map();
  const saved = JSON.parse(raw);
  if (
    saved.seq !== row.seq ||
    saved.epoch !== row.epoch ||
    !Array.isArray(saved.trees)
  )
    throw Error("Workflow pruning checkpoint changed.");
  return new Map(
    saved.trees.map((tree: CheckoutIdentity) => [tree.path, tree]),
  );
}

// An earlier apply verified this tree before starting the Git operations.
// Absence permits finishing journal cleanup, never deleting an unverified ref.
async function alreadyRemoved(tree: CheckoutIdentity | undefined) {
  if (!tree) return false;
  const path = await lstat(tree.path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (path) return false;
  const root = mainRoot(tree);
  if (
    (await entries(root)).some((entry) => entry[0] === `worktree ${tree.path}`)
  )
    return false;
  return (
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

async function removeOwnedTrees(
  row: Candidate,
  trees: Map<string, CheckoutIdentity>,
  previous: Map<string, CheckoutIdentity>,
) {
  if (!trees.size) return;
  if (!previous.size)
    await publishJson(join(runDirectory(row.id), "pruning.json"), {
      seq: row.seq,
      epoch: row.epoch,
      trees: [...trees.values()],
    });
  for (const tree of trees.values()) {
    await git(mainRoot(tree), "worktree", "remove", tree.path);
    await deleteBaseBranch(tree);
  }
}

// A terminal run outcome does not prove that every opening worker registered
// or exited. Keep its claim until a terminal receipt or its session accounts
// for the opening. The caller checks registered users under the same locks.
function unaccountedOpening(
  history: WorkflowEvent[],
  sessions: SessionRecord[],
  runId: string,
) {
  const opening = new Set<unknown>();
  for (const e of history) {
    if (e.type === "dispatch_started") opening.add(e.data.requestId);
    if (
      e.type === "dispatch_finished" &&
      ["completed", "failed", "interrupted", "refused"].includes(
        String(e.data.status),
      )
    )
      opening.delete(e.data.requestId);
  }
  for (const session of sessions)
    if (session.dispatcher === runId) opening.delete(session.requestId);
  return opening.size > 0;
}

async function retire(
  row: Candidate,
  history: WorkflowEvent[],
  apply: boolean,
) {
  const intents = history.filter(
    (e) => e.type === "run_worktree" || e.type === "worktree_claimed",
  );
  const paths = [...new Set(intents.map((e) => String(e.data.path)))].sort();
  return withTreeLocks(paths, 0, async () => {
    const sessions = await listSessions();
    if (unaccountedOpening(history, sessions, row.id)) return false;
    if (await dependent(row.id, paths, sessions)) return false;
    const previous = await retirement(row);
    const trees = new Map<string, CheckoutIdentity>();
    for (const intent of intents) {
      const path = String(intent.data.path);
      if (await alreadyRemoved(previous.get(path))) continue;
      const tree = await inspectTree(intent, history, sessions);
      if (!tree) return false;
      trees.set(tree.path, tree);
    }
    if (apply) {
      await removeOwnedTrees(row, trees, previous);
      const dir = runDirectory(row.id);
      const retired = join(dirname(dir), `.retired-${randomUUID()}`);
      await rename(dir, retired);
      await rm(retired, { recursive: true });
    }
    return true;
  });
}

async function consider(row: Candidate, options: Options) {
  try {
    return await lockedRun(row.id, async () => {
      const m = await readManifest(row.id);
      const { last, history } = checkedHistory(m);
      if (
        options.dispatcher !== null &&
        m.ownerDispatcher !== options.dispatcher
      )
        return false;
      if (
        last.epoch !== row.epoch ||
        last.seq !== row.seq ||
        last.type !== "run_finished"
      )
        return false;
      if (m.epoch !== last.epoch || (await ownerState(m.owner)) !== "dead")
        return false;
      if (
        m.settings.worktree &&
        !history.events.some((e) => e.type === "run_worktree")
      )
        return false;
      return retire(row, history.events, options.apply);
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Workflow writer is busy.")
      return false;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function selectWorkflows(
  options: Options,
  cutoff: number,
  maxBytes: number,
  report: Report,
) {
  const rows: Candidate[] = [];
  let bytes = 0;
  for (const m of await scopedManifests(options.dispatcher)) {
    const count = await size(m.runId);
    bytes += count;
    const { last } = checkedHistory(m);
    if (last.type === "run_finished")
      rows.push({
        id: m.runId,
        epoch: last.epoch,
        seq: last.seq,
        at: last.at,
        bytes: count,
      });
  }
  rows.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  for (const row of rows) {
    if (Date.parse(row.at) >= cutoff && bytes <= maxBytes) break;
    try {
      if (!(await consider(row, options))) continue;
      bytes -= row.bytes;
      report.selectedRunIds ??= [];
      report.selectedRunIds.push(row.id);
      if (options.apply) {
        report.deletedRunIds ??= [];
        report.deletedRunIds.push(row.id);
      }
    } catch (error) {
      report.failedIds.push(row.id);
      console.error(`taube: could not prune ${row.id}: ${error}`);
    }
  }
}

export async function pruneWorkflows(
  options: Options,
  cutoff: number,
  maxBytes: number,
  report: Report,
) {
  const dir = runsDirectory();
  const stat = await lstat(dir).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory() || (await realpath(dir)) !== dir)
    throw Error("Workflow store directory changed.");
  const select = () => selectWorkflows(options, cutoff, maxBytes, report);
  if (options.apply) await withFileLock(join(dir, "prune.lock"), select);
  else await select();
}

// A retained run may still need the turn journal and native conversation, even
// when the session used only a cwd and has no worktree metadata of its own.
export async function neededByWorkflow(s: SessionRecord) {
  if (!s.workflow) return false;
  try {
    const m = await readManifest(s.workflow.runId);
    const { last, history } = checkedHistory(m);
    if (last.type !== "run_finished" || last.data.status !== "completed")
      return true;
    return history.events.some(
      (e) => e.type === "worktree_bound" && e.data.creatorSessionId === s.id,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
