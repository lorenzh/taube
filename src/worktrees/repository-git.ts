// Controls the Git environment for receiver-managed caches and their checkouts.
import { spawn } from "node:child_process";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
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
  if (!/^[\w+.-]+:\/\//.test(value)) {
    if (/^[^/]+:[^/]*@/.test(value))
      throw new RepositoryError("repo_url_has_credentials");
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
  if (
    url.password ||
    (url.username && url.protocol !== "ssh:") ||
    /%|:/.test(url.username)
  )
    throw new RepositoryError("repo_url_has_credentials");
  return value;
}
export function redactRepositoryUrl(value: string) {
  const clean = value
    .split(/[?#]/, 1)[0]
    .replace(/^([\w+.-]+:\/\/)[^/]*@/, "$1")
    .replace(/^[^/]+:[^/]*@/, "");
  try {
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
async function checkConfig(root: string, options: Options) {
  const path = join(root, "config");
  const config = await lstat(path).catch(absent);
  if (!config) return;
  if (!config.isFile() || config.size > 1024 * 1024)
    throw new RepositoryError("repo_config_unsafe");
  const output = await run(
    root,
    ["config", "--no-includes", "--file", path, "--null", "--list"],
    { signal: options.signal },
  ).catch((error) => {
    if (
      error instanceof RepositoryError &&
      error.failure.code === "repo_prepare_failed"
    )
      throw new RepositoryError("repo_config_unsafe");
    throw error;
  });
  for (const entry of output.split("\0").filter(Boolean)) {
    const key = entry.split("\n", 1)[0];
    if (
      !/^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|fsmonitor|hookspath|symlinks)|extensions\.objectformat|remote\.origin\.(?:url|pushurl|fetch|mirror|push)|user\.(?:name|email)|branch\..+\.(?:remote|merge))$/.test(
        key,
      )
    )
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
  if (resolve(cwd) === resolve(root)) return;
  const [dir, name] = relative(root, cwd).split(sep);
  if (dir !== ".worktrees" || !name)
    throw new RepositoryError("repo_config_unsafe");
  const checkout = join(root, dir, name);
  const file = await metadata(join(checkout, ".git"));
  const admin = file.slice(8);
  if (
    !file.startsWith("gitdir: ") ||
    resolve(admin) !== admin ||
    !/^\w[-.\w]*$/.test(relative(join(root, "worktrees"), admin)) ||
    !(await lstat(checkout)).isDirectory() ||
    !(await lstat(admin)).isDirectory() ||
    resolve(admin, await metadata(join(admin, "commondir"))) !== root ||
    (await metadata(join(admin, "gitdir"))) !== join(checkout, ".git") ||
    (await lstat(join(admin, "config.worktree")).catch(absent))
  )
    throw new RepositoryError("repo_config_unsafe");
}
// Resolve receiver-relative paths only at the Git boundary. Otherwise a
// filename like "origin" can select a configured remote and its pushurl.
// The caller's exact spelling remains the identity of the cache.
function explicitTarget(args: string[]) {
  const [command] = args;
  const separator = args.indexOf("--");
  if (!["fetch", "push", "ls-remote"].includes(command) || separator < 0)
    return args;
  const target = validateRepositoryUrl(args[separator + 1]);
  const result = [...args];
  if (!/^[^/]+:/.test(target)) result[separator + 1] = resolve(target);
  if (command === "push" && !result.includes("--progress"))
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
  if (root) {
    await checkLayout(root, cwd);
    await checkConfig(root, options);
  }
  const hooks = await mkdtemp(join(tmpdir(), "taube-hooks-"));
  try {
    const settings = [
      `core.hooksPath=${hooks}`,
      "core.fsmonitor=false",
      "fetch.fsckObjects=true",
      "transfer.fsckObjects=true",
      "gc.auto=0",
      "maintenance.auto=false",
      "fetch.recurseSubmodules=false",
      "submodule.recurse=false",
      "push.recurseSubmodules=no",
      "protocol.ext.allow=never",
    ];
    return await run(
      cwd,
      [...settings.flatMap((v) => ["-c", v]), ...explicitTarget(args)],
      options,
    );
  } finally {
    await rm(hooks, { recursive: true, force: true });
  }
}
