import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { taubeChildEnv } from "./home.ts";
import {
  materializeNpm,
  type Registration,
  repairManagedNpm,
} from "./install.ts";
import { latestNpmBins, npmBins } from "./npm-bins.ts";
import { packageBin } from "./path-adapter.ts";
import { distribution, type Manifest, pinnedPackage } from "./registry.ts";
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

export type SessionLauncher = {
  source:
    | "user-config"
    | "worktree-override"
    | "path"
    | "registry-install"
    | "pinned-npx"
    | "managed"
    | "npx"
    | "uvx";
  command: string;
  args: string[];
  version: string | null;
  spec?: string;
  defaults?: Record<string, string>;
  binDirectory?: string;
};

export type Adapter = {
  launcher: SessionLauncher;
  source: SessionLauncher["source"];
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  installedVersion?: string;
  verified?: boolean;
};

async function registryNpx(entry: Manifest) {
  const { name, version, spec } = pinnedPackage(entry, "npx");
  const bins = await npmBins([entry], false);
  const published = bins[spec];
  const bin =
    published === undefined
      ? (packageBin(name, latestNpmBins(name, bins))?.name ?? basename(name))
      : packageBin(name, published)?.name;
  if (!bin)
    throw new Error(
      `No unambiguous npm package executable for ${spec}. Configure literal argv.`,
    );
  const { args, env } = distribution(entry, "npx");
  const runner = await packageLauncher(spec, bin);
  return {
    source: "npx",
    ...runner,
    args: [...runner.args, ...args],
    spec,
    version,
    defaults: env,
  } satisfies SessionLauncher;
}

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
  {
    signal,
    materialize = true,
    recorded,
    legacy = false,
  }: {
    signal?: AbortSignal;
    materialize?: boolean;
    recorded?: SessionLauncher;
    legacy?: boolean;
  } = {},
): Promise<Adapter> {
  if (!recorded && target.configError) throw new Error(target.configError);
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
  function launch(
    launcher: SessionLauncher,
    installedVersion?: string,
  ): Adapter {
    return {
      launcher,
      source: launcher.source,
      command: launcher.command,
      args: launcher.args,
      env: {
        ...env,
        ...(launcher.binDirectory && {
          PATH: [launcher.binDirectory, env.PATH]
            .filter(Boolean)
            .join(delimiter),
        }),
        ...launcher.defaults,
      },
      installedVersion,
    };
  }
  async function restoreManaged(command: string, version: string | null) {
    if (executableOnPath(command, true) || !materialize) return;
    const id = target.registryId ?? target.id;
    await repairManagedNpm(id, command, version, signal);
  }
  if (recorded) {
    if (recorded.source === "managed")
      await restoreManaged(recorded.command, recorded.version);
    return launch(recorded);
  }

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
    return launch({
      source: worktree ? "worktree-override" : "user-config",
      command,
      args,
      version: null,
    });
  }
  function installedAdapter(
    installed: NonNullable<Registration["installation"]>,
  ) {
    if (
      !isAbsolute(installed.command) ||
      !executableOnPath(installed.command, true) ||
      requiresWindowsShell(installed.command)
    )
      throw new Error(
        `Installed adapter is unavailable at ${installed.command}. Run taube install ${target.registryId ?? target.id} ${installed.binDirectory ? "npx" : "binary"}.`,
      );
    return launch(
      {
        source: installed.managed ? "managed" : "registry-install",
        command: installed.command,
        args: installed.args,
        defaults: installed.env,
        binDirectory: installed.binDirectory,
        version: installed.version,
      },
      installed.version,
    );
  }
  if (target.installation && !(legacy && target.installation.managed)) {
    if (target.installation.managed)
      await restoreManaged(
        target.installation.command,
        target.installation.version,
      );
    return installedAdapter(target.installation);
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
      ...launch(
        {
          source: "path",
          command,
          args:
            legacy && target.id === "grok" && target.pathArgs
              ? [...target.pathArgs]
              : args,
          defaults,
          version: installedVersion ?? null,
        },
        installedVersion,
      ),
      verified,
    };
  }
  if (target.blockedPath)
    throw new Error(
      `Another registry entry claims the PATH executable for ${target.id}. Use the exact registry ID matching the executable name or configure literal argv.`,
    );
  const { manifest, pathArgs } = target;
  const command = pathArgs && executableOnPath(target.launcher, true);
  if (command && !requiresWindowsShell(command)) {
    const local =
      !legacy && manifest?.distribution.npx
        ? distribution(manifest, "npx")
        : undefined;
    return {
      ...launch({
        source: "path",
        command,
        args: local?.args.length ? local.args : [...pathArgs],
        defaults: local?.env,
        version: null,
      }),
      verified: false,
    };
  }
  if (legacy && target.legacyNpx) {
    const spec = target.legacyNpx;
    const bin = basename(spec.slice(0, spec.lastIndexOf("@")));
    return launch({
      source: "pinned-npx",
      ...(await packageLauncher(spec, bin)),
      spec,
      version: spec.slice(spec.lastIndexOf("@") + 1),
    });
  }
  if (!legacy && manifest?.distribution.npx) {
    if (process.platform === "win32")
      return launch(await registryNpx(manifest));
    if (materialize)
      return installedAdapter(await materializeNpm(manifest, signal));
  }
  if (!legacy && manifest?.distribution.uvx) {
    const { name, version } = pinnedPackage(manifest, "uvx");
    const runner = executableOnPath("uvx", true);
    if (!runner || requiresWindowsShell(runner))
      throw new Error(
        `Install uv (including uvx on PATH) to run ${name}, or configure literal argv.`,
      );
    const spec = `${name}==${version}`;
    const { args, env: defaults } = distribution(manifest, "uvx");
    return launch({
      source: "uvx",
      command: runner,
      args: ["--from", spec, name, ...args],
      defaults,
      spec,
      version,
    });
  }
  if (!legacy && manifest?.distribution.binary)
    throw new Error(
      `No matching PATH installation for ${target.id}. Run taube install ${target.registryId ?? target.id} binary or configure literal argv.`,
    );
  throw new Error(
    `No matching PATH installation for ${target.id}. Configure literal argv or run taube install ${target.id} <npx|binary>.`,
  );
}
