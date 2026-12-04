import { realpath } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  type Adapter,
  executableOnPath,
  parseArgv,
  readAgentConfig,
  resolveAdapter,
} from "./adapter.ts";
import { readAuth } from "./auth-state.ts";
import { taubeHome } from "./home.ts";
import {
  type Registration,
  registration,
  registrationForListing,
  registrations,
} from "./install.ts";
import { npmBins } from "./npm-bins.ts";
import {
  detectPathAdapters,
  indexPathExecutables,
  type PathAdapter,
} from "./path-adapter.ts";
import {
  distribution,
  object,
  pinnedPackage,
  registryPackage,
} from "./registry.ts";
import {
  bundledProfiles,
  canonical,
  type RegistryEntry,
  registryIndex,
  reservedTargetId,
  targetIdPattern,
} from "./registry-overlay.ts";

// Launcher behavior and record IDs used by older Taube releases.

export const builtinTargets = [
  {
    id: "codex",
    registryId: "codex-acp",
    launcher: "codex-acp",
    legacyNpx: "@agentclientprotocol/codex-acp@1.13.1",
    pathArgs: [],
  },
  {
    id: "claude",
    registryId: "claude-acp",
    launcher: "claude-agent-acp",
    legacyNpx: "@agentclientprotocol/claude-agent-acp@0.95.0",
    pathArgs: [],
  },
  {
    id: "grok",
    registryId: "grok-build",
    launcher: "grok",
    pathArgs: ["agent", "stdio"],
  },
] as const;

export type BuiltinId = (typeof builtinTargets)[number]["id"];
export type Target = {
  id: string;
  profile?: string;
  profiles?: readonly string[];
  typedId?: string;
  launcher: string;
  legacyNpx?: string;
  pathArgs?: readonly string[];
  registryId?: string;
  manifest?: RegistryEntry;
  registryVersion?: string;
  detected?: PathAdapter;
  installation?: Registration["installation"];
  argv?: [string, ...string[]];
  configError?: string;
  overlayError?: string;
  blockedPath?: boolean;
};

async function configuredTargets(): Promise<Target[]> {
  const path = join(taubeHome(), "config.json");
  const agents = await readAgentConfig(path);
  return Object.entries(agents ?? {}).map(([id, agent]) => {
    if (!targetIdPattern.test(id))
      throw new Error(`Invalid target ID in ${path}: ${JSON.stringify(id)}.`);
    if (reservedTargetId(id))
      throw new Error(`Target ID ${id} is reserved in ${path}.`);
    try {
      const argv = parseArgv(agent, id, path);
      if (/[\\/]/.test(argv[0]) && !isAbsolute(argv[0]))
        throw new Error(
          `Use an absolute executable path or a PATH command for ${id}.`,
        );
      return { id, profile: id, launcher: argv[0], argv };
    } catch (error) {
      return {
        id,
        profile: id,
        launcher: id,
        configError: (error as Error).message,
      };
    }
  });
}

type RegistryIndex = Awaited<ReturnType<typeof registryIndex>>;

function explicitOverlayArgv(id: string, index: RegistryIndex) {
  return index.userEntries.has(id) && index.agents.get(id)?.["x-taube"]?.argv;
}

export function resolvedRegistryId(id: string, index: RegistryIndex) {
  if (explicitOverlayArgv(id, index)) return id;
  return canonical(id, index.aliases);
}

export async function sessionTargetAliases() {
  const { aliases, userEntries, agents } = await registryIndex();
  for (const id of userEntries) {
    if (agents.get(id)?.["x-taube"]?.argv) aliases.delete(id);
  }
  for (const target of await configuredTargets().catch(() => []))
    aliases.delete(target.id);
  return aliases;
}

function registryManifest(
  index: RegistryIndex,
  { id, manifest }: Registration,
) {
  return manifest ? index.registered(manifest) : index.agents.get(id);
}

function exactExecutableId(id: string, name: string) {
  return name.replace(/\.exe$/i, "").toLowerCase() === id;
}

async function pathDetections(
  index: RegistryIndex,
  records: Registration[],
  forListing: boolean,
  only?: string,
) {
  const manifests = new Map(index.agents);
  function addRegistration(record: Registration) {
    if (explicitOverlayArgv(record.id, index)) return;
    const manifest = registryManifest(index, record);
    if (manifest) manifests.set(record.id, manifest);
  }
  for (const record of records) addRegistration(record);
  const detectable = (entry: RegistryEntry) =>
    !entry["x-taube"]?.argv && !index.errors.has(entry.id);
  const bins = await npmBins(
    [...manifests.values()].filter(detectable),
    forListing,
  );
  let lookup: Awaited<ReturnType<typeof indexPathExecutables>> | undefined;
  const candidates = new Map<string, PathAdapter[]>();
  async function detect(id: string) {
    const entry = manifests.get(id);
    if (!entry || !detectable(entry)) return;
    candidates.set(id, await detectPathAdapters(entry, bins, lookup));
  }
  if (only) {
    await detect(only);
    const first = candidates.get(only)?.[0];
    if (!first) return () => ({});
    if (exactExecutableId(only, first.name)) return () => ({ detected: first });
    for (const record of await registrations()) {
      if (record.id !== only) addRegistration(record);
    }
  }
  lookup = await indexPathExecutables();
  await Promise.all(
    [...manifests.keys()].filter((id) => id !== only).map(detect),
  );
  // Count claims by real executable so symlinked launchers cannot hide collisions.
  const commands = new Set(
    [...candidates.values()].flat().map(({ command }) => command),
  );
  const resolved = new Map(
    await Promise.all(
      [...commands].map(
        async (command) =>
          [command, await realpath(command).catch(() => command)] as const,
      ),
    ),
  );
  const owners = new Map<string, Set<string>>();
  for (const [id, adapters] of candidates) {
    for (const { command } of adapters) {
      const executable = resolved.get(command) ?? command;
      const ids = owners.get(executable) ?? new Set<string>();
      ids.add(id);
      owners.set(executable, ids);
    }
  }
  return (id: string) => {
    const choices = candidates.get(id);
    const detected = choices?.find(
      ({ command, name }) =>
        owners.get(resolved.get(command) ?? command)?.size === 1 ||
        exactExecutableId(id, name),
    );
    return { detected, blockedPath: !detected && Boolean(choices?.length) };
  };
}

function registryTarget(
  index: RegistryIndex,
  { id, manifest: registered, installation, configError }: Registration,
  typedId?: string,
  path: Pick<Target, "detected" | "blockedPath"> = {},
): Target {
  const compat: Target | undefined = builtinTargets.find(
    (t) => t.registryId === id,
  );
  const manifest = registryManifest(index, { id, manifest: registered });
  const argv = manifest?.["x-taube"]?.argv;
  const profiles =
    manifest?.["x-taube"]?.profiles ?? (compat && bundledProfiles(id));
  return {
    ...compat,
    id: compat?.id ?? id,
    typedId,
    profile: profiles?.[0] ?? id,
    profiles,
    registryId: id,
    manifest,
    registryVersion: index.agents.get(id)?.version ?? manifest?.version,
    installation,
    configError: index.errors.get(id) ?? configError,
    overlayError: compat && index.errors.get(compat.id),
    ...path,
    argv,
    launcher:
      argv?.[0] ??
      (path.detected?.onPath ? path.detected.name : path.detected?.command) ??
      compat?.launcher ??
      id,
  };
}

function unknownTarget(id: string, index: RegistryIndex) {
  const candidates = [...index.agents.values()].filter((entry) => {
    if (
      entry.name.toLowerCase() === id ||
      entry["x-taube"]?.aliases?.includes(id)
    )
      return true;
    const binary = entry.distribution.binary;
    if (
      object(binary) &&
      Object.values(binary).some(
        (spec) =>
          object(spec) &&
          typeof spec.cmd === "string" &&
          basename(spec.cmd)
            .replace(/\.exe$/i, "")
            .toLowerCase() === id,
      )
    )
      return true;
    return (["npx", "uvx"] as const).some((kind) => {
      try {
        return basename(registryPackage(entry, kind).name) === id;
      } catch {
        return false;
      }
    });
  });
  return new Error(
    `Unknown target ${id}.` +
      (candidates.length
        ? ` Try ${candidates.map((entry) => entry.id).join(", ")}.`
        : " Browse taube surfaces --registry for available IDs."),
  );
}

export async function findTarget(
  id: string | undefined,
  { forListing = false, required = false } = {},
): Promise<Target | undefined> {
  if (id === undefined) return;
  if (!targetIdPattern.test(id)) {
    if (required) throw new Error(`Invalid target ID: ${JSON.stringify(id)}.`);
    return;
  }
  const index = await registryIndex({ forDispatch: !forListing });
  if (explicitOverlayArgv(id, index)) return registryTarget(index, { id }, id);

  // Local config entries can use IDs that would otherwise resolve as aliases.
  if (!reservedTargetId(id)) {
    const manual = (await configuredTargets()).find((t) => t.id === id);
    if (manual) return manual;
  }
  const registryId = resolvedRegistryId(id, index);
  const selected = await (forListing ? registrationForListing : registration)(
    registryId,
  );
  if (
    selected ||
    index.agents.has(registryId) ||
    index.errors.has(registryId) ||
    builtinTargets.some((t) => t.registryId === registryId)
  ) {
    const record = selected ?? { id: registryId };
    const detect = await pathDetections(
      index,
      [record],
      forListing,
      registryId,
    );
    return registryTarget(index, record, id, detect(registryId));
  }
  if (required) throw unknownTarget(id, index);
}

function availability(
  target: Target,
  source: Adapter["source"] | "unavailable",
) {
  if (source === "npx" || source === "uvx") return source;
  if (source !== "unavailable") return "installed";
  const { manifest } = target;
  if (manifest && !target.configError) {
    let platformSupported = false;
    for (const kind of ["npx", "uvx", "binary"] as const) {
      try {
        if (kind === "binary") distribution(manifest, kind);
        else pinnedPackage(manifest, kind);
        platformSupported = true;
        const runner =
          kind === "npx" && process.platform !== "win32" ? "npm" : kind;
        if (kind !== "binary" && executableOnPath(runner, true)) return kind;
      } catch {
        // This distribution is absent or unusable on the host.
      }
    }
    if (!platformSupported) return "unsupported-platform";
  }
  return "install-required";
}

function newerVersion(current: string, installed: string) {
  return current.localeCompare(installed, "en", { numeric: true }) > 0;
}

export async function surfaces(probe?: {
  cwd?: string;
  signal: AbortSignal;
  target?: Target;
}) {
  const discovery = probe ? await import("./model-discovery.ts") : null;
  const cwd = resolve(probe?.cwd ?? ".");
  let registryWarning: string | undefined;
  const selected = new Map<string, Target>();
  if (probe?.target) selected.set(probe.target.id, probe.target);
  else {
    const [index, records, configured] = await Promise.all([
      registryIndex({ forDispatch: false }),
      registrations(),
      configuredTargets(),
    ]);
    registryWarning = index.warning;
    const detect = await pathDetections(index, records, true);
    const legacy = new Map<string, Registration>(
      builtinTargets.map((t) => [t.registryId, { id: t.registryId }]),
    );
    for (const record of records) {
      if (!explicitOverlayArgv(record.id, index)) legacy.set(record.id, record);
    }
    for (const id of index.errors.keys()) {
      if (!legacy.has(id) && !builtinTargets.some((target) => target.id === id))
        legacy.set(id, { id });
    }
    for (const record of legacy.values()) {
      const target = registryTarget(
        index,
        record,
        undefined,
        detect(record.id),
      );
      selected.set(target.id, target);
    }
    for (const target of configured) {
      if (!explicitOverlayArgv(target.id, index))
        selected.set(target.id, target);
    }
    for (const id of index.agents.keys()) {
      if (legacy.has(id) || selected.has(id)) continue;
      const target = registryTarget(index, { id }, undefined, detect(id));
      if (target.detected || target.argv || index.userEntries.has(id))
        selected.set(target.id, target);
    }
  }
  const entries = await Promise.all(
    [...selected.values()].map(async (target) => {
      const { id, profile = target.registryId ?? id, launcher } = target;
      const onPath =
        target.detected?.onPath ??
        Boolean(
          !target.blockedPath &&
            (target.argv || target.pathArgs) &&
            executableOnPath(launcher, true),
        );
      const auth = await readAuth(id, target.registryId);
      const { source, installedVersion, ...models } = discovery
        ? await discovery.discoverModels(target, cwd, probe?.signal)
        : await resolveAdapter(target, cwd, { materialize: false }).then(
            ({ source, installedVersion }) => ({ source, installedVersion }),
            () => ({
              source: "unavailable" as const,
              installedVersion: undefined,
            }),
          );
      const { registryVersion } = target;
      const receiptVersion = target.installation?.version;
      return {
        id,
        profile,
        ...(target.manifest && { registry: target.manifest }),
        launcher: {
          command: launcher,
          onPath,
          source,
          ...(source === "path" && {
            verified: target.detected?.verified ?? false,
          }),
        },
        availability: availability(target, source),
        ...(registryVersion && { registryVersion }),
        ...(installedVersion && { installedVersion }),
        ...(registryVersion &&
          receiptVersion &&
          newerVersion(registryVersion, receiptVersion) && {
            updateAvailable: registryVersion,
          }),
        ...(target.overlayError && { overlayError: target.overlayError }),
        ...(target.configError && { configError: target.configError }),
        ...auth,
        ...models,
      };
    }),
  );
  return { targets: entries, ...(registryWarning && { registryWarning }) };
}
