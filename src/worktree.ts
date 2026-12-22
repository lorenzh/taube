import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { Worktree, WorktreeChanges } from "./contract.ts";
import { DispatchError } from "./dispatch-error.ts";
import { taubeHome } from "./home.ts";
import { withFileLock } from "./session-lease.ts";
import { isRecord } from "./shared/record.ts";
import {
  RepositoryError,
  redactRepositoryUrl,
  repositoryGit,
  repositoryRoot,
  validateRepositoryUrl,
} from "./worktrees/repository-git.ts";
import {
  beginRepository,
  finishClaim,
  type RepositoryClaim,
  repositoryId,
  repositoryPath,
  verifyClaim,
} from "./worktrees/repository-owner.ts";

import { dryRunPush, fetchFailure } from "./worktrees/repository-preflight.ts";

const execute = promisify(execFile);
export async function git(cwd: string, ...args: string[]) {
  if (repositoryRoot(cwd)) return repositoryGit(cwd, args);
  return (
    await execute("git", args, {
      cwd,
      timeout: 10_000,
      maxBuffer: 64 * 1024 * 1024,
    })
  ).stdout;
}
export async function optionalGit(
  cwd: string,
  absent: number,
  ...args: string[]
) {
  try {
    return await git(cwd, ...args);
  } catch (error) {
    if ((error as { code: unknown }).code === absent) return undefined;
    throw error;
  }
}
export function mainRoot(tree: Pick<Worktree, "path">) {
  return dirname(dirname(tree.path));
}
export async function withWorktreeLock<T>(
  path: string,
  work: () => Promise<T>,
) {
  const key = createHash("sha256").update(path).digest("hex");
  return (await withFileLock(
    join(taubeHome(), "worktree-locks", key),
    work,
  )) as T;
}
// An ordinary missing cwd still gets a failed session record. Resolve its
// existing ancestors so a missing path beneath an owned tree stays fenced.
async function admissionPath(cwd: string): Promise<string> {
  try {
    return await realpath(cwd);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      dirname(cwd) === cwd ||
      (await present(cwd))
    )
      throw error;
    return join(await admissionPath(dirname(cwd)), basename(cwd));
  }
}
// A creation holds the same path lock before Git has written a marker.
export async function withCwdAdmission<T>(
  cwd: string,
  register: (canonical: string) => Promise<T>,
  expectedRoot?: string,
) {
  const canonical = await admissionPath(cwd);
  const roots: string[] = [];
  for (let path = canonical; dirname(path) !== path; path = dirname(path)) {
    if (basename(dirname(path)) === ".worktrees") roots.unshift(path);
  }
  if (expectedRoot && !roots.includes(expectedRoot))
    throw Error("Session cwd no longer belongs to its worktree.");
  if (!roots.length) return register(cwd);
  const initial = await stat(canonical, { bigint: true });
  async function enter(index: number): Promise<T> {
    if (index < roots.length)
      return withWorktreeLock(roots[index], () => enter(index + 1));
    const current = await stat(cwd, { bigint: true });
    if (
      current.dev !== initial.dev ||
      current.ino !== initial.ino ||
      (await realpath(cwd)) !== canonical
    )
      throw Error("Dispatch cwd changed during registration.");
    return register(canonical);
  }
  return enter(0);
}
async function present(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
export async function entries(root: string) {
  return (await git(root, "worktree", "list", "--porcelain", "-z"))
    .split("\0\0")
    .map((entry) => entry.split("\0"));
}
const mainError =
  "Cannot find the main checkout of this repository; run --worktree from the main checkout.";
async function checkout(cwd: string) {
  const top = (await git(cwd, "rev-parse", "--show-toplevel")).trimEnd();
  const common = (
    await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
  ).trimEnd();
  if ((await git(cwd, "rev-parse", "--absolute-git-dir")).trimEnd() === common)
    return { root: top, top, common };
  const first = (await entries(cwd))[0];
  if (first.includes("bare")) throw new Error(mainError);
  let candidate = first[0].slice("worktree ".length);
  if (candidate === common) {
    const configured = await optionalGit(
      common,
      1,
      "config",
      "--get",
      "core.worktree",
    );
    if (!configured) throw new Error(mainError);
    candidate = resolve(common, configured.trimEnd());
  }
  try {
    if (
      (await git(candidate, "rev-parse", "--show-toplevel")).trimEnd() ===
        candidate &&
      (
        await git(
          candidate,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        )
      ).trimEnd() === common
    )
      return { root: candidate, top, common };
  } catch {}
  throw new Error(mainError);
}
// Only these probes interpret Git diagnostics. Keep their language predictable.
async function probeRevision(cwd: string, ...args: string[]) {
  if (repositoryRoot(cwd))
    return (await repositoryGit(cwd, ["rev-parse", ...args])).trim();
  const { stdout } = await execute("git", ["rev-parse", ...args], {
    cwd,
    env: { ...process.env, LC_ALL: "C" },
    timeout: 10_000,
  });
  return stdout.trim();
}
async function requireWorktree(cwd: string) {
  try {
    if ((await probeRevision(cwd, "--is-inside-work-tree")) === "true") return;
  } catch (error) {
    // Git uses exit 128 for both failed discovery and unrelated fatal errors.
    if (
      !isRecord(error) ||
      error.code !== 128 ||
      typeof error.stderr !== "string" ||
      !error.stderr.startsWith("fatal: not a git repository (or any ")
    )
      throw error;
  }
  throw new DispatchError(
    "--worktree needs a Git repository; run it inside one or pass --cwd DIR.",
    { code: "worktree_not_a_repository" },
  );
}
async function resolveCommit(cwd: string, ref: string) {
  try {
    return await probeRevision(
      cwd,
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    );
  } catch (error) {
    if (
      !isRecord(error) ||
      error.code !== 1 ||
      typeof error.stderr !== "string"
    )
      throw error;
    // --quiet is silent for a missing ref, but reports a type mismatch.
    if (
      ref !== "HEAD" &&
      error.stderr.startsWith(`error: ${ref}^{commit}: expected commit type,`)
    )
      return undefined;
    if (error.stderr) throw error;
    if (ref !== "HEAD") return undefined;
    const branch = await optionalGit(cwd, 1, "symbolic-ref", "-q", "HEAD");
    // Read the raw ref without peeling it. A missing object or a non-commit
    // still has an object ID, unlike an unborn branch.
    if (
      branch?.startsWith("refs/heads/") &&
      (await optionalGit(
        cwd,
        1,
        "rev-parse",
        "--verify",
        "--quiet",
        branch.trimEnd(),
      )) === undefined
    )
      return undefined;
    throw error;
  }
}
export async function worktreeSnapshot(
  cwd: string,
  ref?: string,
  sshForwarded?: boolean,
) {
  await requireWorktree(cwd);
  const useHead = ref === undefined || ref === "HEAD";
  const base = await resolveCommit(cwd, ref ?? "HEAD");
  if (!base) {
    const repo = (await git(cwd, "rev-parse", "--show-toplevel")).trimEnd();
    const source = ref === undefined ? "HEAD" : `--worktree-base ${ref}`;
    const advice = useHead ? " Make a commit or pass --worktree-base REF." : "";
    throw new DispatchError(
      `${source} does not name a commit in ${repo}.${advice}`.replace(
        /[\r\n\u2028\u2029]+/gu,
        " ",
      ),
      { code: "worktree_base_unknown" },
    );
  }
  const baseRef =
    ref ??
    (
      await optionalGit(cwd, 1, "symbolic-ref", "-q", "--short", "HEAD")
    )?.trimEnd() ??
    null;
  let head: string | undefined;
  if (!sshForwarded) head = useHead ? base : await resolveCommit(cwd, "HEAD");
  return {
    base,
    baseRef,
    dirtyAtStart:
      base === head &&
      !!(await git(cwd, "status", "--porcelain", "--untracked-files=normal")),
  };
}
type SnapshotOptions = {
  snapshot?: Pick<Worktree, "base" | "baseRef" | "dirtyAtStart">;
  sshForwarded?: boolean;
};
export async function validWorktreeName(cwd: string, name: string) {
  const branch = `taube/${name}`;
  return !(
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,128}$/.test(name) ||
    name.includes("..") ||
    name.endsWith(".lock") ||
    !(await optionalGit(cwd, 128, "check-ref-format", "--branch", branch)) ||
    (await optionalGit(cwd, 1, "check-ref-format", `refs/heads/${branch}`)) ===
      undefined
  );
}
export async function planWorktree(
  cwd: string,
  explicit: string,
  requestId: string | undefined,
  id: string,
  ref?: string,
  snapshotOptions?: SnapshotOptions,
) {
  const name = explicit || requestId || `run-${id.slice(0, 8)}`;
  const plan = await planCheckout(
    cwd,
    name,
    ref,
    snapshotOptions,
    !explicit ? requestId : undefined,
  );
  const tree: Worktree = {
    ...plan.tree,
    rootSessionId: id,
    changes: null,
    changesSeq: 0,
  };
  return { ...plan, tree };
}
export async function planCheckout(
  cwd: string,
  name: string,
  ref?: string,
  snapshotOptions?: SnapshotOptions,
  requestId?: string,
) {
  const branch = `taube/${name}`;
  if (!(await validWorktreeName(cwd, name))) {
    throw new Error(
      requestId
        ? `--request-id ${requestId} is not a valid worktree name; pass --worktree NAME.`
        : `Invalid worktree name: ${name}.`,
    );
  }
  const snapshot =
    snapshotOptions?.snapshot ??
    (await worktreeSnapshot(cwd, ref, snapshotOptions?.sshForwarded));
  const { root, common, top } = await checkout(cwd);
  const path = join(root, ".worktrees", name);
  const parent = await present(dirname(path));
  if (parent && !parent.isDirectory())
    throw new Error("Expected .worktrees to be a directory.");
  if (
    (await present(path)) ||
    (await entries(root)).some((entry) => entry[0] === `worktree ${path}`) ||
    (await optionalGit(
      root,
      1,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    )) !== undefined
  )
    throw new Error(`Worktree path or branch already exists: ${name}.`);
  const tree = { path, branch, ...snapshot };
  return { tree, cwd: join(path, relative(top, await realpath(cwd))), common };
}
export const repositoriesDirectory = () => join(taubeHome(), "repositories");

export function checkoutPlan(
  claim: RepositoryClaim,
  base: string,
  ref: string | null,
) {
  const { id, generation, url, source, sessionId } = claim;
  const common = repositoryPath(id);
  const name = `run-${sessionId}`;
  const path = join(common, ".worktrees", name);
  const tree = {
    path,
    base,
    branch: `taube/${name}`,
    baseRef: ref,
    dirtyAtStart: false,
    rootSessionId: sessionId,
    changes: null,
    changesSeq: 0,
    repository: {
      id,
      generation,
      source,
      url: url ? redactRepositoryUrl(url) : null,
    },
  };
  return { tree, common, cwd: path, claim };
}
export async function planRemoteWorktree(
  repo: string,
  ref: string,
  id: string,
  options: {
    signal?: AbortSignal;
    check?: (claim: RepositoryClaim, oid: string) => Promise<void>;
  } = {},
) {
  validateRepositoryUrl(repo);
  if (
    !ref ||
    ref.startsWith("-") ||
    /[:*\s]/.test(ref) ||
    !/^[-a-zA-Z0-9_]+$/.test(id)
  )
    throw new RepositoryError("repo_prepare_failed");
  const claim = await beginRepository({
    id: repositoryId(repo),
    source: "url",
    url: repo,
    kind: "prepare",
    sessionId: id,
  });
  const common = repositoryPath(claim.id);
  const dest = `refs/taube/base/${id}`;
  try {
    await verifyClaim(claim);
    await repositoryGit(
      common,
      [
        "fetch",
        "--progress",
        "--no-write-fetch-head",
        "--no-tags",
        "--",
        repo,
        `${ref}:${dest}`,
      ],
      { signal: options.signal, transfer: true },
    ).catch(fetchFailure);
    await verifyClaim(claim);
    const base = (
      await repositoryGit(common, ["rev-parse", "--verify", `${dest}^{commit}`])
    ).trim();
    await options.check?.(claim, base);
    await dryRunPush(claim, base, options.signal);
    await verifyClaim(claim);
    const plan = checkoutPlan(claim, base, ref);
    return {
      ...plan,
      tree: { ...plan.tree, pushCheck: "dry_run_passed" as const },
    };
  } catch (error) {
    await finishClaim(claim);
    throw error;
  }
}
export async function createWorktree(tree: Worktree, common: string) {
  return createCheckout(tree, common, { rootSessionId: tree.rootSessionId });
}
export type CheckoutIdentity = {
  path: string;
  branch: string;
  base: string;
  owner: { rootSessionId: string } | { kind: "run"; runId: string };
};
export async function createCheckout(
  tree: Pick<Worktree, "path" | "branch" | "base">,
  common: string,
  owner: { rootSessionId: string } | { kind: "run"; runId: string },
) {
  const root = mainRoot(tree);
  await withWorktreeLock(dirname(tree.path), async () => {
    if (
      root !== common &&
      (await optionalGit(root, 1, "check-ignore", "-q", ".worktrees/")) ===
        undefined
    ) {
      await mkdir(join(common, "info"), { recursive: true });
      await appendFile(join(common, "info", "exclude"), "\n/.worktrees/\n");
    }
  });
  await git(root, "branch", tree.branch, tree.base);
  try {
    await git(root, "worktree", "add", tree.path, tree.branch);
  } catch (error) {
    const ref = `refs/heads/${tree.branch}`;
    try {
      // A failing post-checkout hook can leave a registered worktree.
      if (
        !(await entries(root)).some((entry) => entry.includes(`branch ${ref}`))
      )
        await git(root, "update-ref", "-d", ref, tree.base);
    } catch {
      // Preserve the checkout error, including when the ref has moved.
    }
    throw error;
  }
  const admin = (
    await git(tree.path, "rev-parse", "--absolute-git-dir")
  ).trimEnd();
  const temp = join(admin, `taube.${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify({ ...owner, base: tree.base }), {
    flag: "wx",
    mode: 0o600,
  });
  await rename(temp, join(admin, "taube.json"));
}
export async function verifyCheckout(cwd: string, tree: CheckoutIdentity) {
  const top = (await git(cwd, "rev-parse", "--show-toplevel")).trimEnd();
  if (
    top !== tree.path ||
    (await git(cwd, "symbolic-ref", "-q", "HEAD")).trimEnd() !==
      `refs/heads/${tree.branch}`
  )
    throw Error("Workflow checkout path or branch changed.");
  if (
    !(await entries(cwd)).some(
      (e) =>
        e[0] === `worktree ${top}` &&
        e.includes(`branch refs/heads/${tree.branch}`),
    )
  )
    throw Error("Missing workflow Git registration.");
  const admin = (await git(cwd, "rev-parse", "--absolute-git-dir")).trimEnd();
  const marker = JSON.parse(await readFile(join(admin, "taube.json"), "utf8"));
  if (
    marker.base !== tree.base ||
    !Object.entries(tree.owner).every(([k, v]) => marker[k] === v) ||
    (await optionalGit(
      cwd,
      1,
      "merge-base",
      "--is-ancestor",
      tree.base,
      "HEAD",
    )) === undefined
  )
    throw Error("Workflow checkout marker or base changed.");
}
export function freshWorktree({
  repository,
  notes,
  pushCheck,
  path,
  branch,
  base,
  baseRef,
  dirtyAtStart,
  rootSessionId,
}: Worktree): Worktree {
  return {
    repository,
    notes,
    pushCheck,
    path,
    branch,
    base,
    baseRef,
    dirtyAtStart,
    rootSessionId,
    changes: null,
    changesSeq: 0,
  };
}
export async function ownsWorktree(tree: Worktree, requireBranch = false) {
  if (
    dirname(tree.path) !== join(mainRoot(tree), ".worktrees") ||
    tree.branch !== `taube/${basename(tree.path)}`
  )
    return false;
  if (!(await present(tree.path))?.isDirectory()) return false;
  if (
    !(await entries(mainRoot(tree))).some(
      (entry) =>
        entry[0] === `worktree ${tree.path}` &&
        (!requireBranch || entry.includes(`branch refs/heads/${tree.branch}`)),
    )
  )
    return false;
  const admin = (
    await git(tree.path, "rev-parse", "--absolute-git-dir")
  ).trimEnd();
  try {
    return (
      JSON.parse(await readFile(join(admin, "taube.json"), "utf8"))
        .rootSessionId === tree.rootSessionId
    );
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return false;
    throw error;
  }
}
function records(value: string) {
  return value.split("\0").filter(Boolean);
}
async function branchHistory(
  tree: Worktree,
  root: string,
  ref: string,
  allowMissingBaseRef: boolean,
) {
  const branchExists =
    (await optionalGit(root, 1, "show-ref", "--verify", "--quiet", ref)) !==
    undefined;
  const commits = branchExists
    ? Number(await git(root, "rev-list", "--count", `${tree.base}..${ref}`))
    : null;
  if (commits === null || tree.baseRef === null)
    return { commits, merged: null };
  if (commits === 0) return { commits, merged: false };
  const baseTip = allowMissingBaseRef
    ? (
        await optionalGit(
          root,
          1,
          "rev-parse",
          "--verify",
          "--quiet",
          `${tree.baseRef}^{commit}`,
        )
      )?.trim()
    : tree.baseRef;
  const merged =
    baseTip === undefined
      ? null
      : (await optionalGit(
          root,
          1,
          "merge-base",
          "--is-ancestor",
          ref,
          baseTip,
        )) !== undefined;
  return { commits, merged };
}
async function untrackedLines(path: string) {
  const stat = await lstat(path);
  const data = stat.isSymbolicLink()
    ? Buffer.from(await readlink(path))
    : stat.isFile()
      ? await readFile(path)
      : undefined;
  if (!data?.length || data.subarray(0, 8000).includes(0)) return 0;
  let lines = 0;
  for (const byte of data) if (byte === 10) lines++;
  if (data.at(-1) !== 10) lines++;
  return lines;
}
async function uncommittedChanges(tree: Worktree) {
  const status = records(
    await git(
      tree.path,
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
    ),
  );
  let uncommitted = 0,
    files = 0,
    added = 0;
  for (let i = 0; i < status.length; i++) {
    const line = status[i];
    uncommitted++;
    if (/[RC]/.test(line.slice(0, 2))) i++;
    if (!line.startsWith("?? ")) continue;
    files++;
    added += await untrackedLines(join(tree.path, line.slice(3)));
  }
  return { uncommitted, files, added };
}
async function diffChanges(tree: Worktree) {
  const stats = records(
    await git(tree.path, "diff", "--numstat", "-z", tree.base, "--"),
  );
  let files = 0,
    added = 0,
    removed = 0;
  for (let i = 0; i < stats.length; i++) {
    const line = stats[i],
      first = line.indexOf("\t"),
      second = line.indexOf("\t", first + 1);
    files++;
    added += Number(line.slice(0, first)) || 0;
    removed += Number(line.slice(first + 1, second)) || 0;
    if (second === line.length - 1) i += 2; // Rename paths follow the empty field.
  }
  return { files, added, removed };
}
export async function changes(
  tree: Worktree,
  { allowMissingBaseRef = false } = {},
): Promise<WorktreeChanges> {
  const root = mainRoot(tree),
    ref = `refs/heads/${tree.branch}`;
  const exists =
    !!(await present(tree.path)) &&
    (await entries(root)).some((entry) => entry[0] === `worktree ${tree.path}`);
  const { commits, merged } = await branchHistory(
    tree,
    root,
    ref,
    allowMissingBaseRef,
  );
  if (!exists)
    return {
      exists,
      commits,
      merged,
      files: null,
      added: null,
      removed: null,
      uncommitted: null,
    };
  const local = await uncommittedChanges(tree);
  const diff = await diffChanges(tree);
  return {
    exists,
    files: local.files + diff.files,
    added: local.added + diff.added,
    removed: diff.removed,
    commits,
    uncommitted: local.uncommitted,
    merged,
  };
}
