// A transfer claim spans the upload and is handed off to the checkout owner.
import { randomUUID } from "node:crypto";
import type { Worktree } from "../contract.ts";
import { checkoutPlan } from "../worktree.ts";
import {
  cacheId,
  fail,
  format,
  git,
  importBundle,
  receive,
  type Source,
  scratch,
  validateCommit,
} from "./bundle.ts";
import {
  beginRepository,
  finishClaim,
  type RepositoryClaim,
  readRepository,
  repositoryPath,
  verifyClaim,
} from "./repository-owner.ts";

export type Transfer = Pick<Source, "oid" | "objectFormat"> &
  Partial<Source> & { claim?: RepositoryClaim };
const imported = (oid: string) => `refs/taube/imports/${oid}`;
export async function knownObjects(commit: Source) {
  validateCommit(commit);
  const state = await readRepository(commit.id);
  if (!state) return [];
  if (state.source !== "local") fail();
  const cwd = repositoryPath(commit.id);
  if ((await format(cwd)) !== commit.objectFormat)
    fail("repo_object_format_unsupported");
  const refs = await git(
    cwd,
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(objectname)",
    "--count=32",
    "refs/taube/imports/",
  );
  return refs.split("\n").filter(Boolean);
}
export async function upload(commit: Source, skip: boolean) {
  validateCommit(commit);
  const claim = await beginRepository({
    id: commit.id,
    source: "local",
    objectFormat: commit.objectFormat,
    sessionId: randomUUID(),
    kind: "transfer",
  });
  const cwd = repositoryPath(commit.id);
  try {
    await verifyClaim(claim);
    if (!skip)
      await scratch(async (file) => {
        await receive(process.stdin, file);
        await verifyClaim(claim);
        await importBundle(cwd, file, commit);
      });
    if ((await cacheId(cwd, commit.oid)) !== commit.id) fail();
    await verifyClaim(claim);
    const ref = imported(commit.oid);
    if (skip) {
      if ((await git(cwd, "rev-parse", "--verify", ref)) !== commit.oid) fail();
    } else await git(cwd, "update-ref", "--no-deref", ref, commit.oid);
    return { claim };
  } catch (error) {
    await finishClaim(claim);
    throw error;
  }
}
async function notes(cwd: string, oid: string) {
  const found: string[] = [];
  if (/^160000 /m.test(await git(cwd, "ls-tree", "-r", oid)))
    found.push("submodules_not_transferred");
  if (
    await git(
      cwd,
      "grep",
      "-l",
      "-F",
      "version https://git-lfs.github.com/spec/v1",
      oid,
      "--",
    ).catch(() => "")
  )
    found.push("lfs_objects_not_transferred");
  return found;
}
export async function planLocalWorktree(transfer: Transfer, id: string) {
  const { claim, oid, objectFormat } = transfer;
  validateCommit(transfer);
  if (
    claim?.kind !== "transfer" ||
    claim.source !== "local" ||
    claim.id !== transfer.id
  )
    fail();
  await verifyClaim(claim);
  const cwd = repositoryPath(claim.id);
  const next = await beginRepository({
    id: claim.id,
    generation: claim.generation,
    kind: "prepare",
    source: "local",
    sessionId: id,
    objectFormat,
  });
  try {
    if (
      (await format(cwd)) !== objectFormat ||
      (await git(cwd, "rev-parse", "--verify", imported(oid))) !== oid
    )
      fail();
    const plan = checkoutPlan(next, oid, null);
    const tree: Worktree = plan.tree;
    if (tree.repository)
      tree.repository.sourceDirty = transfer.sourceDirty === true;
    const warnings = await notes(cwd, oid);
    if (warnings.length) tree.notes = warnings;
    await verifyClaim(next);
    await finishClaim(claim);
    return plan;
  } catch (error) {
    await finishClaim(next);
    throw error;
  }
}
