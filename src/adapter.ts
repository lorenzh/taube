import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import {
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import type { SessionLauncher } from "./contract.ts";
import { taubeChildEnv } from "./home.ts";
import type { Registration, withAdapterStateLock } from "./install.ts";
import { cachedNpmBins } from "./npm-bins.ts";
import { packageBin } from "./path-adapter.ts";
import {
  binaryDistribution,
  distribution,
  type Manifest,
  pinnedPackage,
} from "./registry.ts";
import { reservedTargetId, targetTaubeFields } from "./registry-overlay.ts";
import { errorMessage } from "./shared/errors.ts";
import { isRecord } from "./shared/record.ts";
import type { Target } from "./targets.ts";

function executableFile(candidate: string) {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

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
      if (executableFile(candidate)) return candidate;
    }
  }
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
    await access(entry, fsConstants.R_OK);
    if (!(await stat(entry)).isFile())
      throw new Error("Invalid npx entry point.");
  } catch (cause) {
    throw new Error(
      `Could not find npx-cli.js beside ${npx}. Install ${launcher} as a native executable.`,
      { cause },
    );
  }
  return { command: process.execPath, args: [entry, ...args] };
}

export type Adapter = {
  launcher: SessionLauncher;
  source: SessionLauncher["source"];
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  installedVersion?: string;
  installedRegistryId?: string;
  verified?: boolean;
  registryCommand?: string;
};

type Runner = { launcher: SessionLauncher; registryCommand: string };

type PendingNpm = {
  source: "npx";
  command: string;
  manifest: Manifest;
  restore?: SessionLauncher;
};

async function npmRoute(
  entry: Manifest,
  restore?: SessionLauncher,
): Promise<PendingNpm | Runner> {
  const { name, version, spec } = pinnedPackage(entry, "npx");
  const bins = await cachedNpmBins();
  const published = bins[spec];
  const bin = packageBin(name, published)?.name;
  if (published !== undefined && !bin)
    throw new Error(
      `No unambiguous npm package executable for ${spec}. Configure literal argv.`,
    );
  // POSIX reads the bin from the actual pinned install. Windows must name it
  // before invoking npx, so neither a historical bin nor a basename is proof.
  if (process.platform !== "win32") {
    if (!executableOnPath("npm", true))
      throw new Error(
        `npm is required on PATH. Run taube install ${entry.id} npx or configure literal argv.`,
      );
    return { source: "npx", command: bin ?? "npm", manifest: entry, restore };
  }
  if (!bin)
    throw new Error(
      `Cannot determine the exact npx executable for ${spec}. Configure literal argv.`,
    );
  const { args, env } = distribution(entry, "npx");
  const runner = await packageLauncher(spec, bin);
  return {
    registryCommand: bin,
    launcher: {
      source: "npx",
      ...runner,
      args: [...runner.args, ...args],
      spec,
      version,
      defaults: env,
    },
  };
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

async function configuredLauncher(
  target: Target,
  cwd: string,
  fields: ReturnType<typeof targetTaubeFields>,
): Promise<SessionLauncher | undefined> {
  const path = join(cwd, ".acpxrc.json");
  const useProject =
    target.projectLauncher === "allow" ||
    (target.projectLauncher === undefined && !target.argv);
  const agents = useProject ? await readAgentConfig(path) : undefined;
  const profile =
    agents &&
    [
      target.typedId ?? target.id,
      ...(fields?.profiles ?? []),
      target.registryId ?? target.id,
    ].find((id) => Object.hasOwn(agents, id));
  const worktree =
    agents && profile !== undefined
      ? parseArgv(agents[profile], profile, path)
      : undefined;
  const override = worktree ?? target.argv;
  if (!override) return;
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
    version: null,
  };
}

function adapterLauncher(fields: ReturnType<typeof targetTaubeFields>) {
  const inherited = taubeChildEnv();
  const fromPath = new Map<string, string>();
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
  return function launch(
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
  };
}

function registryUvx(manifest: Manifest): Runner {
  const { name, version } = pinnedPackage(manifest, "uvx");
  const runner = executableOnPath("uvx", true);
  if (!runner || requiresWindowsShell(runner))
    throw new Error(
      `Install uv (including uvx on PATH) to run ${name}, or configure literal argv.`,
    );
  const spec = `${name}==${version}`;
  const { args, env: defaults } = distribution(manifest, "uvx");
  return {
    registryCommand: name,
    launcher: {
      source: "uvx",
      command: runner,
      args: ["--from", spec, name, ...args],
      defaults,
      spec,
      version,
    },
  };
}

function installationLauncher(
  installed: NonNullable<Registration["installation"]>,
): SessionLauncher {
  return {
    source: installed.managed ? "managed" : "registry-install",
    command: installed.command,
    args: installed.args,
    defaults: installed.env,
    binDirectory: installed.binDirectory,
    version: installed.version,
  };
}

function validateInstallation(installId: string, installed: SessionLauncher) {
  if (
    !isAbsolute(installed.command) ||
    !executableOnPath(installed.command, true) ||
    requiresWindowsShell(installed.command)
  )
    throw new Error(
      `Installed adapter is unavailable at ${installed.command}. Run taube install ${installId} ${installed.binDirectory ? "npx" : "binary"}.`,
    );
}

export class BinaryInstallRequired extends Error {}

async function registryRoute(target: Target): Promise<Runner | PendingNpm> {
  const { manifest } = target;
  const installId = target.registryId ?? target.id;
  const errors: string[] = [];
  if (manifest?.distribution.npx) {
    try {
      return await npmRoute(manifest);
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  if (manifest?.distribution.uvx) {
    try {
      return registryUvx(manifest);
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  let binaryInstall = false;
  if (manifest?.distribution.binary) {
    try {
      binaryDistribution(manifest);
      binaryInstall = true;
      errors.push(
        `No matching PATH installation for ${target.id}. Run taube install ${installId} binary or configure literal argv.`,
      );
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
  const message =
    errors.join(" ") ||
    `No matching PATH installation for ${target.id}. Configure literal argv or run taube install ${installId} <npx|binary>.`;
  if (binaryInstall) throw new BinaryInstallRequired(message);
  throw new Error(message);
}

type Selection = { localOnly?: boolean; recorded?: SessionLauncher };

export function launcherExecutable(command: string, cwd: string) {
  const candidate =
    !isAbsolute(command) && /[/\\]/.test(command)
      ? resolve(cwd, command)
      : command;
  const executable = executableOnPath(candidate, true);
  if (executable && !requiresWindowsShell(executable)) return executable;
}

async function selectedLauncher(
  target: Target,
  cwd: string,
  { localOnly, recorded }: Selection,
) {
  const fields = targetTaubeFields(target);
  const override = recorded ?? (await configuredLauncher(target, cwd, fields));
  const selected =
    override ??
    (target.installation && installationLauncher(target.installation));
  if (!selected) return;
  const installId = target.registryId ?? target.id;
  if (
    !localOnly &&
    selected.source === "managed" &&
    !executableOnPath(selected.command, true)
  ) {
    const { managedPackage } = await import("./install.ts");
    const { manifest } = managedPackage(
      installId,
      selected.command,
      selected.version,
    );
    const route = await npmRoute(manifest, selected);
    if ("manifest" in route) return route;
    throw new Error("Cannot restore a managed installation through npx.");
  }
  if (!override) validateInstallation(installId, selected);
  if (recorded && !launcherExecutable(recorded.command, cwd))
    throw new Error(
      `Missing recorded executable ${recorded.command} for ${installId}.`,
    );
  return adapterLauncher(fields)(
    selected,
    override ? undefined : target.installation?.version,
  );
}

export async function planAdapter(
  target: Target,
  cwd: string,
  { localOnly, recorded }: Selection = {},
): Promise<Adapter | PendingNpm> {
  if (!recorded && target.configError) throw new Error(target.configError);
  const selected = await selectedLauncher(target, cwd, { localOnly, recorded });
  if (selected) return selected;
  const launch = adapterLauncher(targetTaubeFields(target));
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
          args,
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
      `Another registry entry claims the PATH executable for ${target.id}. Check taube surfaces for the matching registry ID or configure literal argv.`,
    );
  if (localOnly) throw new Error("No eligible local launcher");
  const route = await registryRoute(target);
  if ("manifest" in route) return route;
  return { ...launch(route.launcher), registryCommand: route.registryCommand };
}

export async function resolveAdapter(
  target: Target,
  cwd: string,
  {
    signal,
    lock,
    ...selection
  }: Selection & {
    signal?: AbortSignal;
    lock?: typeof withAdapterStateLock;
  } = {},
): Promise<Adapter> {
  const plan = await planAdapter(target, cwd, selection);
  if (!("manifest" in plan)) return plan;
  const { materializeNpm, repairManagedNpm } = await import("./install.ts");
  const launch = adapterLauncher(targetTaubeFields(target));
  const { manifest, restore } = plan;
  if (restore) {
    await repairManagedNpm(
      manifest.id,
      restore.command,
      restore.version,
      signal,
      lock,
    );
    return launch(restore, restore.version ?? undefined);
  }
  const installed = await materializeNpm(manifest, signal, lock);
  const launcher = installationLauncher(installed);
  validateInstallation(manifest.id, launcher);
  return launch(launcher, installed.version);
}
