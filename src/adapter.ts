import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import {
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { taubeChildEnv } from "./home.ts";
import { distribution } from "./registry.ts";
import { reservedTargetId, targetTaubeFields } from "./registry-overlay.ts";
import type { Target } from "./targets.ts";

export function executableOnPath(command: string, configured = false) {
  const extensions =
    process.platform === "win32" && !(configured && extname(command))
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
      : [""];
  const directories = isAbsolute(command)
    ? [""]
    : (process.env.PATH ?? "").split(delimiter);
  for (const directory of directories) {
    if (configured && !isAbsolute(directory) && !isAbsolute(command)) continue;
    for (const extension of extensions) {
      const candidate = resolve(directory, command + extension);
      try {
        accessSync(candidate, fsConstants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readAgentConfig(path: string) {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  let config: unknown;
  try {
    config = JSON.parse(source);
  } catch (cause) {
    throw new Error(`Invalid JSON in ${path}`, { cause });
  }
  if (!isRecord(config)) throw new Error(`Expected an object in ${path}`);
  const { agents } = config;
  if (agents === undefined) return;
  if (!isRecord(agents))
    throw new Error(`Expected an agents object in ${path}`);
  return agents;
}

export function parseArgv(agent: unknown, profile: string, path: string) {
  if (!isRecord(agent) || Object.keys(agent).some((key) => key !== "argv")) {
    throw new Error(
      `The direct adapter accepts only agents.${profile}.argv in ${path}`,
    );
  }
  const { argv } = agent;
  if (
    !Array.isArray(argv) ||
    !argv.every((arg) => typeof arg === "string" && !arg.includes("\0")) ||
    !argv[0]?.trim()
  ) {
    throw new Error(
      `agents.${profile}.argv in ${path} requires a command and string arguments`,
    );
  }
  return argv as [string, ...string[]];
}

function requiresWindowsShell(command: string) {
  return process.platform === "win32" && /\.(bat|cmd)$/i.test(command);
}

async function packageLauncher(spec: string, launcher: string) {
  const npx = executableOnPath("npx", true);
  if (!npx) throw new Error(`Install ${launcher} or put npx on PATH.`);

  const args = ["--yes", "--package", spec, "--", launcher];
  if (!requiresWindowsShell(npx)) return { command: npx, args };

  // Standard Windows npm installs place the JS entry point beside the npx shim.
  const entry = join(dirname(npx), "node_modules", "npm", "bin", "npx-cli.js");
  try {
    await access(entry);
  } catch (cause) {
    throw new Error(
      `Could not find npx-cli.js beside ${npx}. Install ${launcher} as a native executable.`,
      { cause },
    );
  }
  return { command: process.execPath, args: [entry, ...args] };
}

export type Adapter = {
  source:
    | "user-config"
    | "worktree-override"
    | "path"
    | "registry-install"
    | "pinned-npx";
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  installedVersion?: string;
  verified?: boolean;
};

export class PathInitializationError extends Error {
  constructor(adapter: Adapter, target: Target, cause: unknown) {
    const id = target.registryId ?? target.id;
    const overlay = reservedTargetId(id)
      ? ""
      : ` or x-taube.argv in the registry overlay for ${id}`;
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `ACP initialize failed for ${adapter.command}: ${detail.trimEnd().replace(/\.$/, "")}. Configure agents.${target.typedId ?? target.id}.argv in .acpxrc.json${overlay}.`,
      { cause },
    );
  }
}

export async function resolveAdapter(
  target: Target,
  cwd: string,
): Promise<Adapter> {
  if (target.configError) throw new Error(target.configError);
  const inherited = taubeChildEnv();
  const fromPath = new Map<string, string>();
  const fields = targetTaubeFields(target);
  for (const [variable, bin] of Object.entries(fields?.envFromPath ?? {})) {
    if (
      process.env[variable] !== undefined ||
      Object.hasOwn(inherited, variable)
    )
      continue;
    const executable = executableOnPath(bin, true);
    if (executable) fromPath.set(variable, executable);
  }
  const env = { ...inherited, ...Object.fromEntries(fromPath) };
  const path = join(cwd, ".acpxrc.json");
  const agents = target.argv ? undefined : await readAgentConfig(path);
  const profile =
    agents &&
    [
      target.typedId ?? target.id,
      ...(target.profiles ?? []),
      target.registryId ?? target.id,
    ].find((id) => Object.hasOwn(agents, id));
  const worktree =
    agents && profile !== undefined
      ? parseArgv(agents[profile], profile, path)
      : undefined;
  const override = worktree ?? target.argv;
  if (override) {
    const [executable, ...args] = override;
    const command = worktree ? executable : executableOnPath(executable, true);
    if (!command)
      throw new Error(
        `Cannot find an executable for configured target ${target.id}. Check agents.${target.id}.argv and PATH.`,
      );
    if (requiresWindowsShell(command))
      throw new Error(
        "On Windows, set the adapter command to a native executable or an interpreter.",
      );
    return {
      source: worktree ? "worktree-override" : "user-config",
      command,
      args,
      env,
    };
  }

  const installed = target.installation;
  if (installed) {
    if (
      !isAbsolute(installed.command) ||
      !executableOnPath(installed.command, true) ||
      requiresWindowsShell(installed.command)
    )
      throw new Error(
        "Installed adapter is unavailable. Repeat the install command.",
      );
    return {
      source: "registry-install",
      command: installed.command,
      args: installed.args,
      env: {
        ...env,
        ...(installed.binDirectory && {
          PATH: [installed.binDirectory, env.PATH]
            .filter(Boolean)
            .join(delimiter),
        }),
        ...installed.env,
      },
      installedVersion: installed.version,
    };
  }
  if (target.detected) {
    const {
      command,
      args,
      env: defaults,
      installedVersion,
      verified,
    } = target.detected;
    return {
      source: "path",
      command,
      args,
      env: { ...env, ...defaults },
      installedVersion,
      verified,
    };
  }
  if (!target.pathArgs)
    throw new Error(
      (target.blockedPath
        ? `Another registry entry claims the PATH executable for ${target.id}. Use the exact registry ID matching the executable name.`
        : `No matching PATH installation for ${target.id}.`) +
        ` Configure literal argv or run taube install ${target.id} <npx|binary>.`,
    );
  const command = target.blockedPath
    ? undefined
    : executableOnPath(target.launcher, true);
  if (!command || requiresWindowsShell(command)) {
    if (target.legacyNpx)
      return {
        source: "pinned-npx",
        ...(await packageLauncher(target.legacyNpx, target.launcher)),
        env,
      };
    throw new Error(
      `Install ${target.launcher} on PATH, configure literal argv, or run taube install ${target.registryId ?? target.id} <npx|binary>.`,
    );
  }
  const local = target.manifest?.distribution.npx
    ? distribution(target.manifest, "npx")
    : undefined;
  return {
    source: "path",
    command,
    args: local?.args.length ? local.args : [...target.pathArgs],
    verified: false,
    env: { ...env, ...local?.env },
  };
}
