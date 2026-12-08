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
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { taubeHome } from "./home.ts";
import { withFileLock } from "./session-lease.ts";

export type Worktree = {
  path: string;
  branch: string;
  base: string;
  baseRef: string | null;
  dirtyAtStart: boolean;
  rootSessionId: string;
  changes: Changes | null;
  changesSeq: number;
  changesError?: string;
};
type Changes = {
  exists: boolean;
  commits: number | null;
  merged: boolean | null;
  files: number | null;
  added: number | null;
  removed: number | null;
  uncommitted: number | null;
};
const execute = promisify(execFile);
export async function git(cwd: string, ...args: string[]) {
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
export function mainRoot(tree: Worktree) {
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
export async function worktreeSnapshot(cwd: string, ref?: string) {
  const base = (
    await git(
      cwd,
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref ?? "HEAD"}^{commit}`,
    )
  ).trim();
  const baseRef =
    ref ??
    (
      await optionalGit(cwd, 1, "symbolic-ref", "-q", "--short", "HEAD")
    )?.trimEnd() ??
    null;
  return {
    base,
    baseRef,
    dirtyAtStart: !!(await git(
      cwd,
      "status",
      "--porcelain",
      "--untracked-files=normal",
    )),
  };
}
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
  shared?: Pick<Worktree, "base" | "baseRef" | "dirtyAtStart">,
) {
  const name = explicit || requestId || `run-${id.slice(0, 8)}`;
  const branch = `taube/${name}`;
  if (!(await validWorktreeName(cwd, name))) {
    throw new Error(
      !explicit && requestId
        ? `--request-id ${requestId} is not a valid worktree name; pass --worktree NAME.`
        : `Invalid worktree name: ${name}.`,
    );
  }
  const { root, common, top } = await checkout(cwd);
  const snapshot = shared ?? (await worktreeSnapshot(cwd, ref));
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
  const tree: Worktree = {
    path,
    branch,
    ...snapshot,
    rootSessionId: id,
    changes: null,
    changesSeq: 0,
  };
  return { tree, cwd: join(path, relative(top, await realpath(cwd))), common };
}
export const repositoriesDirectory = () => join(taubeHome(), "repositories");

export async function planRemoteWorktree(
  repo: string,
  ref: string,
  id: string,
) {
  if (!ref || ref.startsWith("-") || ref.includes(":") || ref.includes("*"))
    throw new Error("--ref requires a fetchable branch, tag or commit");
  const common = join(
    repositoriesDirectory(),
    createHash("sha256").update(repo).digest("hex"),
  );
  return withWorktreeLock(common, async () => {
    await mkdir(common, { recursive: true, mode: 0o700 });
    await git(common, "init", "--bare");
    await git(common, "config", "remote.origin.url", repo);
    await git(
      common,
      "-c",
      "protocol.ext.allow=never",
      "fetch",
      "--no-tags",
      "--",
      "origin",
      ref,
    );
    const base = (
      await git(common, "rev-parse", "--verify", "FETCH_HEAD^{commit}")
    ).trim();
    const name = `run-${id}`;
    const path = join(common, ".worktrees", name);
    const tree: Worktree = {
      path,
      base,
      branch: `taube/${name}`,
      baseRef: ref,
      dirtyAtStart: false,
      rootSessionId: id,
      changes: null,
      changesSeq: 0,
    };
    return { tree, common, cwd: path };
  });
}
export async function createWorktree(tree: Worktree, common: string) {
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
  await writeFile(
    temp,
    JSON.stringify({ rootSessionId: tree.rootSessionId, base: tree.base }),
    { flag: "wx", mode: 0o600 },
  );
  await rename(temp, join(admin, "taube.json"));
}
export function freshWorktree({
  path,
  branch,
  base,
  baseRef,
  dirtyAtStart,
  rootSessionId,
}: Worktree): Worktree {
  return {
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
async function branchHistory(tree: Worktree, root: string, ref: string) {
  const branchExists =
    (await optionalGit(root, 1, "show-ref", "--verify", "--quiet", ref)) !==
    undefined;
  const commits = branchExists
    ? Number(await git(root, "rev-list", "--count", `${tree.base}..${ref}`))
    : null;
  const merged =
    commits === null || tree.baseRef === null
      ? null
      : commits > 0 &&
        (await optionalGit(
          root,
          1,
          "merge-base",
          "--is-ancestor",
          ref,
          tree.baseRef,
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
export async function changes(tree: Worktree): Promise<Changes> {
  const root = mainRoot(tree),
    ref = `refs/heads/${tree.branch}`;
  const exists =
    !!(await present(tree.path)) &&
    (await entries(root)).some((entry) => entry[0] === `worktree ${tree.path}`);
  const { commits, merged } = await branchHistory(tree, root, ref);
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
