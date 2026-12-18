// Fences managed Git configuration and keeps transport arguments independent of remotes.
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { DispatchError } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";
import { type GitRun, repositoryProcess } from "./repository-process.ts";
import { gitDestination, repositoryError } from "./repository-url.ts";

export function repositoriesDirectory() {
  return join(taubeHome(), "repositories");
}

export function managedPath(cwd: string) {
  const child = relative(repositoriesDirectory(), resolve(cwd));
  const [id] = child.split(sep);
  return /^[a-f0-9]{64}$/.test(id)
    ? join(repositoriesDirectory(), id)
    : undefined;
}

export function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

const unsafe = () =>
  repositoryError(
    "repo_config_unsafe",
    "Managed repository Git configuration is unsafe or unsupported.",
  );
const inertOrigin = /^remote\.origin\.(?:url|pushurl|fetch|push|mirror)$/;
// The managed cache carries only what Taube put there, so its own scope stays an
// allowlist. An unexpected key there means the cache is not the one Taube made.
const cacheConfig =
  /^(?:core\.(?:filemode|logallrefupdates|ignorecase|precomposeunicode|symlinks)|fetch\.fsckobjects)$/;
// The receiver's own configuration belongs to the operator, who keeps aliases,
// colors, a pager and merge preferences there. Every managed run pins its hooks
// path, fsmonitor, redirects, integrity checks, allowed protocols, terminal
// prompt and ref format on the command line or in the environment, so ordinary
// settings cannot reach the operation. Refused is what can still run a program
// of its own, move the destination or redefine where the repository lives.
const unsafeHostConfig =
  /^(?:(?:filter|diff|merge)\..*\.(?:clean|smudge|process|textconv|command|driver)|diff\.external|core\.(?:gitproxy|alternaterefscommand|askpass|sshcommand|worktree|bare|repositoryformatversion|sharedrepository)|(?:uploadpack|receive|protocol|remote|gpg|extensions)\..*)$/;

function allowedConfig(scope: string, key: string, value: string) {
  // Includes are expanded, so an included key is checked under the scope of the
  // file that pulled it in and the pointer itself needs no further judgement.
  if (/^include(?:if)?\.(?:.*\.)?path$/.test(key)) return true;
  if (scope === "local") {
    if (["core.hookspath", "core.fsmonitor"].includes(key)) return true;
    if (inertOrigin.test(key)) return true;
    if (key === "core.repositoryformatversion") return /^[01]$/.test(value);
    if (key === "core.bare") return value === "true";
    if (key === "extensions.objectformat")
      return ["sha1", "sha256"].includes(value);
    return cacheConfig.test(key) && /^(?:true|false)$/.test(value);
  }
  if (scope !== "global" && scope !== "system") return false;
  return !unsafeHostConfig.test(key);
}

async function regular(path: string) {
  const info = await lstat(path).catch(missing);
  if (info && !info.isFile()) throw unsafe();
  return info;
}

async function checkBarePaths(common: string) {
  await regular(join(common, "config"));
  for (const name of [
    "objects",
    "refs",
    "objects/info",
    "objects/pack",
    "info",
    "refs/heads",
    "refs/heads/taube",
    "refs/taube",
    "refs/taube/base",
    "worktrees",
    ".worktrees",
  ]) {
    const info = await lstat(join(common, name)).catch(missing);
    if (info && !info.isDirectory()) throw unsafe();
  }
  for (const name of [
    "shallow",
    "info/grafts",
    "objects/info/alternates",
    "objects/info/http-alternates",
    "config.worktree",
  ]) {
    if (await lstat(join(common, name)).catch(missing)) throw unsafe();
  }
  const packs = await readdir(join(common, "objects", "pack")).catch(missing);
  if (packs?.some((name) => name.endsWith(".promisor"))) throw unsafe();
  for (const name of ["HEAD", "packed-refs"]) await regular(join(common, name));
}

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return !!path && !isAbsolute(path) && !path.startsWith("..");
}

// A link above the cache belongs to the operator, for example a Taube home
// under a symlinked directory, and cannot move a managed operation; Git records
// the resolved form in the checkout pointer anyway. Only a link at or below the
// containing directory can move an operation, so every path is compared in its
// resolved form against that directory resolved, never against itself.
// `checkBarePaths` has already established by lstat that the containing
// directory is itself no link.
async function resolvedUnder(directory: string, path: string, name: string) {
  const root = await realpath(directory).catch(missing);
  return !!root && (await realpath(path).catch(missing)) === join(root, name);
}

async function sameResolved(left: string, right: string) {
  const path = await realpath(left).catch(missing);
  return !!path && path === (await realpath(right).catch(missing));
}

async function checkoutGitDir(common: string, cwd: string) {
  if (common === cwd) return common;
  const path = resolve(cwd);
  const trees = join(common, ".worktrees");
  if (
    !inside(trees, path) ||
    !(await resolvedUnder(trees, path, relative(trees, path)))
  )
    throw unsafe();
  let checkout = path;
  while (dirname(checkout) !== trees) {
    if (await lstat(join(checkout, ".git")).catch(missing)) throw unsafe();
    checkout = dirname(checkout);
  }
  const pointer = join(checkout, ".git");
  if (!(await regular(pointer))) throw unsafe();
  const gitfile = /^gitdir: (.+)\n?$/.exec(await readFile(pointer, "utf8"));
  const admin = gitfile && resolve(checkout, gitfile[1]);
  const administrative = join(common, "worktrees");
  if (!admin || !(await resolvedUnder(administrative, admin, basename(admin))))
    throw unsafe();
  await verifyAdmin(admin, pointer);
  return admin;
}

async function verifyAdmin(admin: string, pointer: string) {
  for (const file of ["HEAD", "index", "gitdir", "commondir"])
    await regular(join(admin, file));
  if (
    (await readFile(join(admin, "commondir"), "utf8")).trimEnd() !== "../.." ||
    !(await sameResolved(
      (await readFile(join(admin, "gitdir"), "utf8")).trimEnd(),
      pointer,
    )) ||
    (await lstat(join(admin, "config.worktree")).catch(missing))
  )
    throw unsafe();
}

function rewriteSetting(key: string) {
  return /^url\.(.+)\.(insteadof|pushinsteadof)$/.exec(key);
}

function checkRewrites(
  config: Awaited<ReturnType<typeof configEntries>>,
  destination: string,
  command: string,
) {
  for (const { key, value } of config) {
    const rule = rewriteSetting(key);
    if (
      !rule ||
      !destination.startsWith(value) ||
      (rule[2] === "pushinsteadof" && command !== "push")
    )
      continue;
    const rewritten = rule[1] + destination.slice(value.length);
    gitDestination(rewritten);
    if (rewritten !== destination) throw unsafe();
  }
}

async function configEntries(cwd: string, gitDir: string) {
  const config = await repositoryProcess({
    cwd,
    args: [`--git-dir=${gitDir}`, "config", "--list", "--show-scope", "--null"],
  }).catch((error: unknown) => {
    if (
      error instanceof DispatchError &&
      error.failure.code === "repo_prepare_failed"
    )
      throw unsafe();
    throw error;
  });
  const fields = config.split("\0");
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [key, ...value] = fields[i + 1].split("\n");
    const scope = fields[i];
    const setting = value.join("\n");
    if (!rewriteSetting(key) && !allowedConfig(scope, key, setting))
      throw unsafe();
    entries.push({ scope, key, value: setting });
  }
  return entries;
}

export async function inspectRepositoryGit(common: string, cwd = common) {
  await checkBarePaths(common);
  const gitDir = await checkoutGitDir(common, cwd);
  const config = await configEntries(cwd, gitDir);
  return { config, gitDir };
}

export async function ensureRepositoryHooks() {
  const path = join(taubeHome(), "repository-hooks");
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  await hooksDirectory();
}

async function hooksDirectory() {
  const path = join(taubeHome(), "repository-hooks");
  const info = await lstat(path).catch(missing);
  if (
    !info?.isDirectory() ||
    info.mode & 0o077 ||
    (process.getuid && info.uid !== process.getuid()) ||
    (await readdir(path)).length
  )
    throw unsafe();
  return path;
}

export async function repositoryGit(
  common: string,
  cwd: string,
  args: string[],
  options: { signal?: AbortSignal; transfer?: GitRun["transfer"] } = {},
) {
  const command = args[0];
  if (
    (command === "fetch" || command === "push") &&
    options.transfer !== command
  )
    throw unsafe();
  const transfer = command === "bundle" ? "bundle" : options.transfer;
  const { config, gitDir } = await inspectRepositoryGit(common, cwd);
  if (command === "fetch" || command === "push") {
    const destination = args.at(-2);
    if (!destination || args.at(-3) !== "--") throw unsafe();
    checkRewrites(config, destination, command);
  }
  const hooks = await hooksDirectory();
  return repositoryProcess({
    cwd,
    ...options,
    transfer,
    args: [
      `--git-dir=${gitDir}`,
      ...(gitDir === common ? [] : [`--work-tree=${checkoutTop(cwd, common)}`]),
      "-c",
      `core.hooksPath=${hooks}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.fsync=all",
      "-c",
      "fetch.fsckObjects=true",
      "-c",
      "http.followRedirects=false",
      // Every layout check below expects the classic ref files, so the cache
      // keeps that format even where the host defaults to reftable.
      "-c",
      "init.defaultRefFormat=files",
      ...args,
    ],
  });
}

function checkoutTop(cwd: string, common: string) {
  return join(
    common,
    ".worktrees",
    relative(join(common, ".worktrees"), cwd).split(sep)[0],
  );
}

export async function repositoryTransfer(
  common: string,
  options: {
    kind: "fetch" | "push";
    destination: string;
    refspec: string;
    signal?: AbortSignal;
    dryRun?: boolean;
  },
) {
  const { kind, destination, refspec, signal, dryRun } = options;
  return repositoryGit(
    common,
    common,
    [
      kind,
      "--progress",
      ...(kind === "fetch"
        ? [
            "--no-write-fetch-head",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-auto-maintenance",
            "--refmap=",
          ]
        : ["--no-follow-tags", "--recurse-submodules=no"]),
      ...(dryRun ? ["--dry-run"] : []),
      "--",
      gitDestination(destination),
      refspec,
    ],
    { signal, transfer: kind },
  );
}
