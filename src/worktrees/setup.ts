import { spawn } from "node:child_process";
import { constants, writeSync } from "node:fs";
import { access, mkdir, open, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stopAdapter } from "../acp-process.ts";
import type { SessionRecord } from "../contract.ts";
import { readConfig } from "../dispatch-defaults.ts";
import { DispatchError } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";

export type SetupProfile = {
  argv: string[];
  timeoutMs?: number;
  env?: Record<string, string>;
};
type RecordSetup = NonNullable<SessionRecord["setup"]>;

function safePath(path: string, root: string) {
  const rel = relative(root, path);
  return (
    isAbsolute(path) &&
    !path.replaceAll("\\", "/").split("/").includes("node_modules") &&
    (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
  );
}

async function trustedPath(root: string) {
  const dirs: string[] = [];
  for (const raw of (process.env.PATH ?? "").split(delimiter)) {
    if (!safePath(raw, root)) continue;
    const dir = await realpath(raw).catch(() => undefined);
    if (dir && safePath(dir, root)) dirs.push(dir);
  }
  return { dirs, path: dirs.join(delimiter) };
}
async function programPath(program: string, root: string) {
  const { dirs, path } = await trustedPath(root);
  let candidates: string[] = [];
  if (isAbsolute(program)) candidates = [program];
  else if (!/[\\/]/.test(program))
    candidates = dirs.map((d) => join(d, program));
  for (const candidate of candidates) {
    try {
      const file = await realpath(candidate);
      if (
        !safePath(candidate, root) ||
        !safePath(file, root) ||
        !(await stat(file)).isFile()
      )
        continue;
      await access(file, constants.X_OK);
      return { file, path };
    } catch {
      /* Try the next trusted directory. */
    }
  }
  throw new DispatchError(
    "Setup executable unavailable outside the checkout.",
    { code: "setup_tool_missing" },
  );
}

export async function resolveSetup(name: string, cwd?: string) {
  const profiles = (await readConfig()).setupProfiles;
  if (!profiles || !Object.hasOwn(profiles, name))
    throw new DispatchError("Unknown setup profile.", {
      code: "setup_profile_unknown",
    });
  const {
    argv: [program, ...args],
    env,
    timeoutMs,
  } = profiles[name];
  const root =
    cwd === undefined
      ? resolve(taubeHome(), "repositories")
      : await realpath(cwd);
  const { file, path } = await programPath(program, root);
  return {
    file,
    name,
    args,
    env: { ...env, PATH: path },
    timeoutMs: Math.min(timeoutMs ?? 300000, 2147483647),
  };
}

async function execute(
  profile: Awaited<ReturnType<typeof resolveSetup>>,
  cwd: string,
  fd: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const child = spawn(profile.file, profile.args, {
    cwd,
    env: profile.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let remaining = 1024 * 1024;
  function log(data: Buffer) {
    if (remaining <= 0) return;
    try {
      remaining -= writeSync(fd, data.subarray(0, remaining));
    } catch {
      remaining = 0;
    }
  }
  child.stdout.on("data", log);
  child.stderr.on("data", log);
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  });
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  const timer = AbortSignal.timeout(profile.timeoutMs);
  const cancel = AbortSignal.any([signal, timer]);
  const aborted = new Promise<null>((resolve) =>
    cancel.addEventListener("abort", () => resolve(null), { once: true }),
  );
  const code = await Promise.race([exited, aborted]);
  await stopAdapter(child, exited);
  await Promise.race([closed, aborted]);
  child.stdout.destroy();
  child.stderr.destroy();
  signal.throwIfAborted();
  if (timer.aborted)
    throw new DispatchError("Setup timed out.", { code: "setup_timeout" });
  return code;
}

export async function checkSetup(
  options: {
    setup?: string;
    worktree?: string;
    cwd?: string;
    alias?: string;
    session?: string;
  },
  managed: boolean,
) {
  if (!options.setup) return;
  if (
    (options.worktree === undefined && !managed) ||
    options.alias ||
    options.session
  )
    throw new Error("--setup requires a new worktree.");
  return resolveSetup(
    options.setup,
    managed ? undefined : (options.cwd ?? "."),
  );
}
export async function runSetup(
  profile: Awaited<ReturnType<typeof checkSetup>>,
  cwd: string,
  signal: AbortSignal,
  handle: { id: string; setSetup: (record: RecordSetup) => Promise<unknown> },
) {
  if (!profile) return;
  const start = Date.now();
  let exitCode: number | null = null;
  const save = (
    status: RecordSetup["status"],
    errorCode: string | null = null,
  ) =>
    handle.setSetup({
      profile: profile.name,
      status,
      exitCode,
      errorCode,
      durationMs: Date.now() - start,
    });
  await save("running");
  try {
    const root = await realpath(cwd);
    if (!safePath(await realpath(profile.file), root))
      throw new DispatchError("Setup executable is inside the worktree.", {
        code: "setup_tool_missing",
      });
    const dir = join(taubeHome(), "setup-logs");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const log = await open(join(dir, `${handle.id}.log`), "wx", 0o600);
    try {
      exitCode = await execute(profile, cwd, log.fd, signal);
    } finally {
      await log.close();
    }
    if (exitCode !== 0)
      throw new DispatchError("Setup failed. See the private setup log.", {
        code: "setup_failed",
      });
    await save("completed");
  } catch (error) {
    if (signal.aborted) {
      await save("interrupted");
      throw signal.reason;
    }
    const failure =
      error instanceof DispatchError
        ? error
        : new DispatchError("Could not run setup.", { code: "setup_failed" });
    await save("failed", failure.failure.code);
    throw failure;
  }
}
