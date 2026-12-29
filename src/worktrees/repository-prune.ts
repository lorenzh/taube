// A preview is informational. Apply checks the receiver's current state
// under the shared cache lock before retiring exactly one generation.
import { readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { readCurrentSessionState, sessionsDirectory } from "../sessions.ts";
import { errorMessage } from "../shared/errors.ts";
import { active } from "../worktree-prune.ts";
import { repositoryRefs } from "./repository-evidence.ts";
import { repositoryGit } from "./repository-git.ts";
import { repositoryKey } from "./repository-inventory.ts";
import {
  adoptLegacyRepository,
  hasRetirement,
  readLegacyRepository,
  readRepository,
  recoverRetirement,
  repositoryPath,
  retireRepository,
  withRepositoryLock,
} from "./repository-owner.ts";
import {
  directoryIdentity,
  directoryNames,
  mountPoints,
  scanRepository,
} from "./repository-scan.ts";

type Reason =
  | "unsafe_path"
  | "unverified"
  | "registered_worktree"
  | "active_session"
  | "retained_ref";
type Report = {
  id: string;
  generation: string | null;
  mode: "apply" | "preview";
  action: "absent" | "would_remove" | "removed" | "kept";
  reasons: Reason[];
  sizeBytes: number | null;
  errorCode?:
    | "repo_prune_failed"
    | "repo_generation_changed"
    | "repo_prune_blocked";
};
function kept(report: Report, ...reasons: Reason[]) {
  report.action = "kept";
  report.reasons = reasons;
  if (report.mode === "apply") report.errorCode = "repo_prune_blocked";
  return report;
}
function changed(report: Report) {
  report.action = "kept";
  report.errorCode = "repo_generation_changed";
  return report;
}
async function identity(id: string, mounts: Set<string>) {
  const path = repositoryPath(id);
  try {
    const parent = await directoryIdentity(dirname(path));
    const root = await directoryIdentity(path);
    if (
      root.dev !== parent.dev ||
      mounts.has(path) ||
      mounts.has(dirname(path))
    )
      throw Error("unsafe_path");
    return root.key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
async function sessionsFor(id: string, path: string) {
  const directory = sessionsDirectory();
  const sessions = [];
  let busy = false;
  for (const name of await directoryNames(directory)) {
    if (!name.endsWith(".json")) continue;
    const record = await readCurrentSessionState(join(directory, name));
    const { session } = record;
    const matches =
      session.worktree?.repository?.id === id ||
      session.worktree?.path.startsWith(path + sep) ||
      session.cwd === path ||
      session.cwd?.startsWith(path + sep);
    if (!matches) continue;
    sessions.push(session);
    if (await active(record)) busy = true;
  }
  return { busy, sessions };
}
async function blockers(id: string, generation?: string) {
  const reasons: Reason[] = [];
  const path = repositoryPath(id);
  const root = await realpath(path);
  const gitDir = (
    await repositoryGit(path, [
      "rev-parse",
      "--absolute-git-dir",
      "--is-bare-repository",
    ])
  ).trimEnd();
  if (gitDir !== `${root}\ntrue`) return ["unverified" as const];
  const { sessions, busy } = await sessionsFor(id, path);
  if (busy) reasons.push("active_session");
  if (
    (await directoryNames(join(path, "worktrees"))).length ||
    (await directoryNames(join(path, ".worktrees"))).length
  )
    reasons.push("registered_worktree");
  if (
    (await repositoryRefs(id, generation, sessions)).some((r) => !r.delivered)
  )
    reasons.push("retained_ref");
  return reasons;
}

// Leave the marker in place until the other files are gone. Recovery can
// then verify the directory after an interruption during physical cleanup.
async function removeRetired(id: string, path: string) {
  await scanRepository(path, Date.now() + 30000, await mountPoints());
  const marker = ".taube-owner.json";
  for (const name of await readdir(path)) {
    if (name !== marker)
      await rm(join(path, name), { recursive: true, force: true });
  }
  await unlink(join(path, marker)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  await rmdir(path);
  await recoverRetirement(id);
}
async function resume(report: Report) {
  if (report.mode === "preview") {
    report.action = "would_remove";
    return report;
  }
  const path = await recoverRetirement(report.id);
  if (path) {
    report.generation = basename(path);
    await removeRetired(report.id, path);
  }
  report.action = "removed";
  return report;
}
async function inspect(report: Report, before: string | undefined) {
  const { id } = report;
  const mounts = await mountPoints();
  const current = await identity(id, mounts);
  if (before !== current) return changed(report);
  if (!current) return report;
  const state = await readRepository(id);
  report.generation = state?.generation ?? null;
  if (state?.claims.length) return kept(report, "active_session");
  if (!state && !(await readLegacyRepository(id).catch(() => undefined)))
    return kept(report, "unverified");
  const path = repositoryPath(id);
  report.sizeBytes = (
    await scanRepository(path, Date.now() + 30000, mounts)
  ).sizeBytes;
  const reasons = await blockers(id, state?.generation);
  if (reasons.length) return kept(report, ...reasons);
  if (report.mode === "preview") {
    report.action = "would_remove";
    return report;
  }
  if ((await identity(id, mounts)) !== before) return changed(report);
  const owner = state ?? (await adoptLegacyRepository(id));
  report.generation = owner.generation;
  if (owner.identity !== before) return changed(report);
  const retired = await retireRepository(id, owner.generation);
  await removeRetired(id, retired);
  report.action = "removed";
  return report;
}

export async function pruneRepository(
  id: string,
  apply: boolean,
): Promise<Report> {
  const report: Report = {
    id,
    mode: apply ? "apply" : "preview",
    generation: null,
    action: "absent",
    sizeBytes: null,
    reasons: [],
  };
  if (!repositoryKey.test(id)) return kept(report, "unsafe_path");
  try {
    const pending = await hasRetirement(id);
    const before = pending
      ? undefined
      : await identity(id, await mountPoints());
    if (!apply)
      return await (pending ? resume(report) : inspect(report, before));
    return await withRepositoryLock(id, async () => {
      if (await hasRetirement(id)) return resume(report);
      if (pending) return changed(report);
      return inspect(report, before);
    });
  } catch (error) {
    if (errorMessage(error) === "unsafe_path")
      return kept(report, "unsafe_path");
    report.action = "kept";
    report.errorCode = "repo_prune_failed";
    return report;
  }
}
