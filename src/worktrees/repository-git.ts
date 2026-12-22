// Controls the Git environment for receiver-managed caches and their checkouts.
import { spawn } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { DispatchError } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";

const messages = {
  repo_auth_failed: "Check repository credentials on the receiver.",
  repo_ref_not_found: "The requested ref does not exist upstream.",
  repo_fetch_failed: "Unable to fetch the repository from the receiver.",
  repo_push_preflight_failed:
    "Push dry run failed. Check write access from the receiver.",
  git_missing: "Git is missing. Run taube hosts check NAME on the caller.",
  repo_url_invalid:
    "Specify a repository URL or path without leading dashes or control characters.",
  repo_url_has_credentials:
    "Remove credentials or signed parameters. Configure a credential helper on the receiver.",
  repo_transport_denied: "This repository transport is disabled.",
  repo_config_unsafe:
    "Cannot verify the managed repository configuration or ownership.",
  repo_transfer_timeout: "Repository transfer timed out.",
  repo_prepare_failed:
    "Repository preparation failed. Check access, the ref and object integrity (fetch.fsckObjects is enabled).",
};
export class RepositoryError extends DispatchError {
  readonly code: number;
  readonly stderr: string;
  constructor(reason: keyof typeof messages, code = -1, stderr = "") {
    super(`${reason}: ${messages[reason]} ${stderr}`.trim(), { code: reason });
    this.code = code;
    this.stderr = stderr;
  }
}
const scheme = /^[\w+.-]+:\/\//;
const scp = /^(?:([^/@:]*)@)?(\[[^\]]+\]|[^/@:]+):/;

function sshUsername(name: string) {
  return (
    /^[a-z_][a-z0-9_.-]{0,31}$/i.test(name) &&
    !/^(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-)/i.test(name) &&
    !/(?:^|[-_.])(?:token|secret|credential|password)(?:[-_.]|$)/i.test(name)
  );
}

function validateScp(value: string) {
  if (!/^[^/]+:/.test(value)) return;
  const remote = scp.exec(value);
  if (
    !remote ||
    (remote[1] !== undefined && !sshUsername(remote[1])) ||
    value.slice(remote[0].length).includes("@")
  )
    throw new RepositoryError("repo_url_has_credentials");
  if (remote[2].startsWith("-")) throw new RepositoryError("repo_url_invalid");
}

export function validateRepositoryUrl(value: string) {
  if (
    typeof value !== "string" ||
    !value ||
    value !== value.trim() ||
    value.startsWith("-") ||
    /\p{Cc}/u.test(value)
  )
    throw new RepositoryError("repo_url_invalid");
  if (/^[\w+.-]+::/.test(value))
    throw new RepositoryError("repo_transport_denied");
  if (/[?#]/.test(value)) throw new RepositoryError("repo_url_has_credentials");
  if (!scheme.test(value)) {
    validateScp(value);
    return value;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RepositoryError("repo_url_invalid");
  }
  if (!["http:", "https:", "git:", "ssh:", "file:"].includes(url.protocol))
    throw new RepositoryError("repo_transport_denied");
  const authority = value.slice(value.indexOf("://") + 3).split("/", 1)[0];
  if (
    authority.includes("@") &&
    (url.protocol !== "ssh:" ||
      !sshUsername(authority.slice(0, authority.lastIndexOf("@"))))
  )
    throw new RepositoryError("repo_url_has_credentials");
  if (
    /\\|%40/i.test(authority) ||
    url.hostname.startsWith("-") ||
    (url.protocol !== "file:" && (!authority || !url.hostname))
  )
    throw new RepositoryError("repo_url_invalid");
  return value;
}
export function redactRepositoryUrl(value: string) {
  const clean = value.split(/[?#]/, 1)[0];
  try {
    if (scheme.test(clean))
      return validateRepositoryUrl(
        clean.replace(/^([\w+.-]+:\/\/)[^/]*@/, "$1"),
      );
    // An extra @ after the scp delimiter can be a misplaced password.
    const remote = scp.exec(clean);
    if (remote?.[1] !== undefined)
      return validateRepositoryUrl(clean.slice(remote[1].length + 1));
    return validateRepositoryUrl(clean);
  } catch {
    return "[redacted]";
  }
}
export function repositoryRoot(cwd: string) {
  const base = join(taubeHome(), "repositories");
  const [id] = relative(base, cwd).split(sep);
  return /^[a-f0-9]{64}$/.test(id) ? join(base, id) : undefined;
}
type Options = {
  signal?: AbortSignal;
  transfer?: boolean;
  idleMs?: number;
  totalMs?: number;
};
function limit(value: string | undefined, fallback: number) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : fallback;
}
function environment() {
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (
      /^GIT_(?:CONFIG(?:$|_COUNT|_KEY_|_VALUE_|_PARAMETERS)|DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|EXEC_PATH|TRACE|CURL_VERBOSE)/.test(
        name,
      )
    )
      delete env[name];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    LC_ALL: "C",
    GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
}
function gitFailure(code: number, stderr: string) {
  if (/transport .* not allowed/i.test(stderr))
    return new RepositoryError("repo_transport_denied", code);
  const safe = stderr.match(
    /non-fast-forward|fetch first|remote rejected|rejected|permission denied|authentication failed|couldn't find remote ref|repository not found|not a git repository|could not read from remote repository|invalid refspec|unable to access/gi,
  );
  return new RepositoryError(
    "repo_prepare_failed",
    code,
    safe?.join(" ") ?? "",
  );
}
async function run(cwd: string, args: string[], options: Options) {
  options.signal?.throwIfAborted();
  const group = process.platform !== "win32";
  const child = spawn("git", args, {
    cwd,
    detached: group,
    env: environment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let timeout = false;
  const kill = () => {
    if (!child.pid) return;
    try {
      if (group) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  };
  const expire = () => {
    timeout = true;
    kill();
  };
  const total = options.transfer
    ? (options.totalMs ?? limit(process.env.TAUBE_REPO_TOTAL_MS, 1800000))
    : 10000;
  const timer = setTimeout(expire, total);
  const idle = options.transfer
    ? setTimeout(
        expire,
        options.idleMs ?? limit(process.env.TAUBE_REPO_IDLE_MS, 60000),
      )
    : undefined;
  let overflow = false;
  const buffers = [[] as Buffer[], [] as Buffer[]];
  let size = 0;
  for (const [i, stream] of [child.stdout, child.stderr].entries())
    stream.on("data", (chunk: Buffer) => {
      idle?.refresh();
      size += chunk.length;
      if (size > 64 * 1024 * 1024) {
        overflow = true;
        kill();
      } else buffers[i].push(chunk);
    });
  options.signal?.addEventListener("abort", kill, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) =>
      child
        .once("close", resolve)
        .once("error", (error: NodeJS.ErrnoException) =>
          reject(
            new RepositoryError(
              error.code === "ENOENT" ? "git_missing" : "repo_prepare_failed",
            ),
          ),
        ),
    );
    options.signal?.throwIfAborted();
    if (timeout) throw new RepositoryError("repo_transfer_timeout");
    if (code !== 0 || overflow)
      throw gitFailure(code ?? -1, Buffer.concat(buffers[1]).toString());
    return Buffer.concat(buffers[0]).toString();
  } finally {
    clearTimeout(timer);
    clearTimeout(idle);
    options.signal?.removeEventListener("abort", kill);
  }
}
const absent = (e: NodeJS.ErrnoException) => {
  if (e.code !== "ENOENT") throw e;
};
// Managed config is writable from the checkout. Host config may supply
// credentials and preferences, but must not launch filters or redirect Git.
const localKey =
  /^(?:core\.(?:filemode|logallrefupdates|ignorecase|precomposeunicode|fsmonitor|hookspath|symlinks)|remote\.origin\.(?:url|pushurl|fetch|mirror|push)|user\.(?:name|email)|branch\..+\.(?:remote|merge))$/;
const unsafeHostKey =
  /^(?:(?:filter|diff|merge)\..*\.(?:clean|smudge|process|textconv|command|driver)|diff\.external|core\.(?:gitproxy|alternaterefscommand|askpass|sshcommand|worktree|bare|repositoryformatversion|sharedrepository)|(?:uploadpack|receive|remote|gpg|extensions)\..*)$/;

function allowedConfig(scope: string, key: string, value: string) {
  if (scope === "system" || scope === "global") {
    // Managed commands disable LFS below. Signing preferences and the default
    // push remote cannot select the explicit transfer destination.
    if (
      /^(?:filter\.lfs\.(?:clean|smudge|process)|gpg\.format|remote\.pushdefault)$/.test(
        key,
      )
    )
      return true;
    return !unsafeHostKey.test(key);
  }
  if (scope !== "local") return false;
  if (key === "core.repositoryformatversion") return /^[01]$/.test(value);
  if (key === "core.bare") return value === "true";
  if (key === "extensions.objectformat")
    return ["sha1", "sha256"].includes(value);
  return localKey.test(key);
}

function checkRewrite(key: string, value: string, args: string[]) {
  const rule = /^url\.(.*)\.(insteadof|pushinsteadof)$/.exec(key);
  if (!rule || !["fetch", "push", "ls-remote"].includes(args[0])) return;
  if (rule[2] === "pushinsteadof" && args[0] !== "push") return;
  const target = args[args.indexOf("--") + 1];
  if (!target.startsWith(value)) return;
  const rewritten = rule[1] + target.slice(value.length);
  validateRepositoryUrl(rewritten);
  if (rewritten !== target) throw new RepositoryError("repo_config_unsafe");
}

async function checkConfig(
  cwd: string,
  gitDir: string,
  args: string[],
  signal?: AbortSignal,
) {
  const output = await run(
    cwd,
    [
      `--git-dir=${gitDir}`,
      "config",
      "--includes",
      "--show-scope",
      "--null",
      "--list",
    ],
    { signal },
  ).catch((error) => {
    if (
      error instanceof RepositoryError &&
      error.failure.code === "repo_prepare_failed"
    )
      throw new RepositoryError(
        "repo_config_unsafe",
        error.code,
        error.code === 129
          ? "The receiver needs Git with config --show-scope support."
          : "",
      );
    throw error;
  });
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0)
    throw new RepositoryError("repo_config_unsafe");
  for (let i = 0; i < fields.length; i += 2) {
    const [key, ...lines] = fields[i + 1].split("\n");
    const value = lines.join("\n");
    checkRewrite(key, value, args);
    if (!allowedConfig(fields[i], key, value))
      throw new RepositoryError("repo_config_unsafe");
  }
}
async function metadata(path: string) {
  const entry = await lstat(path).catch(absent);
  if (!entry?.isFile() || entry.size > 4096)
    throw new RepositoryError("repo_config_unsafe");
  return (await readFile(path, "utf8")).trimEnd();
}
async function checkLayout(root: string, cwd: string) {
  for (const name of ["", ".worktrees", "worktrees", "refs", "objects"]) {
    const entry = await lstat(join(root, name)).catch(absent);
    if (entry && !entry.isDirectory())
      throw new RepositoryError("repo_config_unsafe");
  }
  for (const name of [
    ".git",
    "config.worktree",
    "commondir",
    "objects/info/alternates",
    "shallow",
  ])
    if (await lstat(join(root, name)).catch(absent))
      throw new RepositoryError("repo_config_unsafe");
  const config = await lstat(join(root, "config")).catch(absent);
  if (config && (!config.isFile() || config.size > 1024 * 1024))
    throw new RepositoryError("repo_config_unsafe");
  if (resolve(cwd) === root) return root;
  return checkCheckout(root, cwd);
}

async function checkCheckout(root: string, cwd: string) {
  const [dir, name] = relative(root, cwd).split(sep);
  if (dir !== ".worktrees" || !name)
    throw new RepositoryError("repo_config_unsafe");
  const checkout = join(root, dir, name);
  const file = await metadata(join(checkout, ".git"));
  // Git can canonicalize a parent of the configured home when it writes
  // either backlink. Only accept paths under the same verified store.
  const canonical = await realpath(root);
  const admin = file.slice(8);
  const store = admin.startsWith(join(canonical, "worktrees") + sep)
    ? canonical
    : root;
  if (
    !file.startsWith("gitdir: ") ||
    resolve(admin) !== admin ||
    !/^\w[-.\w]*$/.test(relative(join(store, "worktrees"), admin)) ||
    !(await lstat(checkout)).isDirectory() ||
    !(await lstat(admin)).isDirectory() ||
    resolve(admin, await metadata(join(admin, "commondir"))) !== store ||
    ![join(checkout, ".git"), join(canonical, dir, name, ".git")].includes(
      await metadata(join(admin, "gitdir")),
    ) ||
    (await lstat(join(admin, "config.worktree")).catch(absent))
  )
    throw new RepositoryError("repo_config_unsafe");
  return admin;
}
// Resolve receiver-relative paths only at the Git boundary. Otherwise a
// filename like "origin" can select a configured remote and its pushurl.
// The caller's exact spelling remains the identity of the cache.
function explicitTarget(args: string[], managed: boolean) {
  const [command] = args;
  const separator = args.indexOf("--");
  if (!["fetch", "push", "ls-remote"].includes(command)) return args;
  if (separator < 0) {
    if (managed) throw new RepositoryError("repo_config_unsafe");
    return args;
  }
  const target = validateRepositoryUrl(args[separator + 1]);
  const result = [...args];
  if (!/^[^/]+:/.test(target)) result[separator + 1] = resolve(target);
  if (command !== "ls-remote" && !result.includes("--progress"))
    result.splice(1, 0, "--progress");
  return result;
}
export async function repositoryGit(
  cwd: string,
  args: string[],
  options: Options = {},
) {
  // Only a managed bare store has its Git config directly under this root.
  // Caller worktrees can contain an unrelated file or directory named config.
  const root = repositoryRoot(cwd);
  const command = explicitTarget(args, !!root);
  if (root) {
    const gitDir = await checkLayout(root, cwd);
    await checkConfig(cwd, gitDir, command, options.signal);
  }
  const hooks = await mkdtemp(join(tmpdir(), "taube-hooks-"));
  try {
    const settings = [
      `core.hooksPath=${hooks}`,
      "core.fsmonitor=false",
      "worktree.useRelativePaths=false",
      "filter.lfs.clean=",
      "filter.lfs.smudge=",
      "filter.lfs.process=",
      "filter.lfs.required=false",
      "fetch.fsckObjects=true",
      "transfer.fsckObjects=true",
      "gc.auto=0",
      "maintenance.auto=false",
      "fetch.recurseSubmodules=false",
      "submodule.recurse=false",
      "push.recurseSubmodules=no",
      "protocol.ext.allow=never",
      "http.followRedirects=false",
      "push.followTags=false",
    ];
    return await run(cwd, [...settings.flatMap((v) => ["-c", v]), ...command], {
      ...options,
      transfer:
        options.transfer || ["fetch", "push", "ls-remote"].includes(args[0]),
    });
  } finally {
    await rm(hooks, { recursive: true, force: true });
  }
}
