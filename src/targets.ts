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
import type { Registration } from "./install.ts";
import { npmBins } from "./npm-bins.ts";
import {
  detectPathAdapters,
  detectRequiredCommand,
  indexPathExecutables,
  type PathAdapter,
  registryBinNames,
} from "./path-adapter.ts";
import { distribution, newerVersion, pinnedPackage } from "./registry.ts";
import {
  canonical,
  type RegistryEntry,
  recordTargetId,
  registryIndex,
  requiredCommands,
  reservedTargetId,
  targetIdPattern,
  targetTaubeFields,
} from "./registry-overlay.ts";
import { isRecord } from "./shared/record.ts";

export type Target = {
  id: string;
  typedId?: string;
  launcher: string;
  registryId?: string;
  manifest?: RegistryEntry;
  registryVersion?: string;
  detected?: PathAdapter;
  detectedFrom?: { command: string; verified: false };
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
      return { id, launcher: argv[0], argv };
    } catch (error) {
      return {
        id,
        launcher: id,
        configError: (error as Error).message,
      };
    }
  });
}

type RegistryIndex = Awaited<ReturnType<typeof registryIndex>>;
type TargetDetection = Partial<
  Pick<Target, "detected" | "detectedFrom" | "blockedPath" | "launcher">
>;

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

function claimRank(id: string, adapter: PathAdapter) {
  const exact = adapter.name.replace(/\.exe$/i, "").toLowerCase() === id;
  // Only matches backed by npm or wheel ownership carry an installed version.
  return (adapter.installedVersion !== undefined ? 2 : 0) + Number(exact);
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
  const eligible = (entry: RegistryEntry) =>
    detectable(entry) && (!entry["x-taube"]?.retired || entry.id === only);
  const bins = await npmBins(
    [...manifests.values()].filter(eligible),
    forListing,
  );
  let lookup: Awaited<ReturnType<typeof indexPathExecutables>> | undefined;
  const candidates = new Map<string, PathAdapter[]>();
  async function detect(id: string) {
    const entry = manifests.get(id);
    if (!entry || !eligible(entry)) return;
    candidates.set(id, await detectPathAdapters(entry, bins, lookup));
  }
  const launcher = (id: string) => {
    const entry = manifests.get(id);
    return entry && registryBinNames(entry, bins)[0];
  };
  function detection(id: string, detected?: PathAdapter): TargetDetection {
    const entry = manifests.get(id);
    const command =
      forListing &&
      !detected &&
      entry &&
      detectable(entry) &&
      !entry["x-taube"]?.retired
        ? detectRequiredCommand(requiredCommands(entry), lookup)
        : undefined;
    return {
      detected,
      launcher: launcher(id),
      ...(command && { detectedFrom: { command, verified: false } }),
    };
  }
  if (only) {
    await detect(only);
    const first = candidates.get(only)?.[0];
    // Explicit requests can still use a retired entry's own launcher.
    if (!first || manifests.get(only)?.["x-taube"]?.retired)
      return () => detection(only, first);
    const { registrations } = await import("./install.ts");
    for (const record of await registrations()) {
      if (record.id !== only) addRegistration(record);
    }
  }
  lookup = await indexPathExecutables();
  await Promise.all(
    [...manifests.keys()].filter((id) => id !== only).map(detect),
  );
  return resolvePathClaims(candidates, detection);
}

async function resolvePathClaims(
  candidates: Map<string, PathAdapter[]>,
  detection: (id: string, detected?: PathAdapter) => TargetDetection,
) {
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
  const owners = new Map<string, { rank: number; ids: Set<string> }>();
  for (const [id, adapters] of candidates) {
    for (const adapter of adapters) {
      const { command } = adapter;
      const executable = resolved.get(command) ?? command;
      const rank = claimRank(id, adapter);
      const owner = owners.get(executable);
      if (!owner || rank > owner.rank)
        owners.set(executable, { rank, ids: new Set([id]) });
      else if (rank === owner.rank) owner.ids.add(id);
    }
  }
  return (id: string) => {
    const choices = candidates.get(id);
    const detected = choices?.find((adapter) => {
      const { command } = adapter;
      const owner = owners.get(resolved.get(command) ?? command);
      return owner?.ids.size === 1 && owner.rank === claimRank(id, adapter);
    });
    return {
      ...detection(id, detected),
      blockedPath: !detected && Boolean(choices?.length),
    };
  };
}

function registryTarget(
  index: RegistryIndex,
  { id, manifest: registered, installation, configError }: Registration,
  typedId?: string,
  path: TargetDetection = {},
): Target {
  const manifest = registryManifest(index, { id, manifest: registered });
  const argv = manifest?.["x-taube"]?.argv;
  const recordId = recordTargetId(id);
  return {
    id: recordId,
    typedId,
    registryId: id,
    manifest,
    registryVersion: index.official.get(id)?.version ?? manifest?.version,
    installation,
    configError: index.errors.get(id) ?? configError,
    overlayError: recordId !== id ? index.errors.get(recordId) : undefined,
    ...path,
    argv,
    launcher:
      argv?.[0] ??
      (path.detected?.onPath ? path.detected.name : path.detected?.command) ??
      path.launcher ??
      id,
  };
}

export async function unknownTarget(
  id: string,
  index: Pick<RegistryIndex, "agents">,
) {
  const bins = await npmBins(index.agents.values(), false);
  const candidates = [...index.agents.values()].filter((entry) => {
    if (
      entry.name.toLowerCase() === id ||
      entry["x-taube"]?.aliases?.includes(id) ||
      registryBinNames(entry, bins).some(
        (name) => name.replace(/\.exe$/i, "").toLowerCase() === id,
      )
    )
      return true;
    const binary = entry.distribution.binary;
    if (
      isRecord(binary) &&
      Object.values(binary).some(
        (spec) =>
          isRecord(spec) &&
          typeof spec.cmd === "string" &&
          basename(spec.cmd)
            .replace(/\.exe$/i, "")
            .toLowerCase() === id,
      )
    )
      return true;
    return false;
  });
  return new Error(
    `Unknown target ${id}.` +
      (candidates.length
        ? ` Matches: ${candidates.map((entry) => `${id} → ${entry.id}`).join(", ")}.`
        : " Browse taube surfaces --registry for available IDs."),
  );
}

async function localTarget(id: string, index: RegistryIndex) {
  if (explicitOverlayArgv(id, index)) return registryTarget(index, { id }, id);

  // Local config entries can use IDs that would otherwise resolve as aliases.
  if (!reservedTargetId(id)) {
    const manual = (await configuredTargets()).find((t) => t.id === id);
    if (manual) return manual;
  }
}

export async function defaultsTarget(id: string) {
  const index = await registryIndex();
  const local = await localTarget(id, index);
  if (local) return local;
  const registryId = resolvedRegistryId(id, index);
  return { typedId: id, id: recordTargetId(registryId), registryId };
}

export async function findTarget(
  id: string | undefined,
  { forListing = false, required = false, tolerateBrokenReceipt = false } = {},
): Promise<Target | undefined> {
  if (id === undefined) return;
  if (!targetIdPattern.test(id)) {
    if (required) throw new Error(`Invalid target ID: ${JSON.stringify(id)}.`);
    return;
  }
  const index = await registryIndex({ forDispatch: !forListing });
  const local = await localTarget(id, index);
  if (local) return local;
  const registryId = resolvedRegistryId(id, index);
  const { registration, registrationForListing } = await import("./install.ts");
  const selected = await (forListing || tolerateBrokenReceipt
    ? registrationForListing
    : registration)(registryId);
  if (
    selected ||
    index.agents.has(registryId) ||
    index.errors.has(registryId)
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
  if (required) throw await unknownTarget(id, index);
}

function availability(
  target: Target,
  source: Adapter["source"] | "unavailable",
) {
  if (source === "npx" || source === "uvx") return source;
  if (source !== "unavailable") return "installed";
  const { manifest } = target;
  if (manifest && !target.argv && !target.configError) {
    return distributionAvailability(manifest);
  }
  return "install-required";
}

function distributionAvailability(manifest: RegistryEntry) {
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
  return "install-required";
}

function localSurfaceRecords(index: RegistryIndex, records: Registration[]) {
  const local = new Map<string, Registration>(
    [...index.agents.keys()]
      .filter((id) => recordTargetId(id) !== id)
      .map((id) => [id, { id }]),
  );
  for (const record of records) {
    if (!explicitOverlayArgv(record.id, index)) local.set(record.id, record);
  }
  for (const id of index.errors.keys()) {
    if (!local.has(id) && canonical(id, index.aliases) === id)
      local.set(id, { id });
  }
  return local;
}

async function selectSurfaces(selected: Map<string, Target>, cached: boolean) {
  const { registrations } = await import("./install.ts");
  const [index, records, configured] = await Promise.all([
    registryIndex({ forDispatch: cached }),
    registrations(),
    configuredTargets(),
  ]);
  const detect = await pathDetections(index, records, !cached);
  const local = localSurfaceRecords(index, records);
  for (const record of local.values()) {
    const target = registryTarget(index, record, undefined, detect(record.id));
    selected.set(target.id, target);
  }
  for (const target of configured) {
    if (!explicitOverlayArgv(target.id, index)) selected.set(target.id, target);
  }
  for (const id of index.agents.keys()) {
    if (local.has(id) || selected.has(id)) continue;
    const target = registryTarget(index, { id }, undefined, detect(id));
    if (
      target.detected ||
      target.detectedFrom ||
      target.argv ||
      index.userEntries.has(id)
    )
      selected.set(target.id, target);
  }
  return index.warning;
}

export async function surfaces({
  full = false,
  cached = false,
  probe,
}: {
  full?: boolean;
  cached?: boolean;
  probe?: {
    cwd?: string;
    signal: AbortSignal;
    target?: Target;
  };
} = {}) {
  const discovery = probe ? await import("./model-discovery.ts") : null;
  const cwd = resolve(probe?.cwd ?? ".");
  let registryWarning: string | undefined;
  const selected = new Map<string, Target>();
  if (probe?.target) selected.set(probe.target.id, probe.target);
  else registryWarning = await selectSurfaces(selected, cached);
  const { lastCheck } = await import("./adapter-update.ts");
  const { installedAdapter } = await import("./installed-target.ts");
  const entries = await Promise.all(
    [...selected.values()].map(async (target) => {
      const { id, launcher, manifest, registryId } = target;
      const profile =
        targetTaubeFields(target)?.profiles?.[0] ?? registryId ?? id;
      const auth = await readAuth(id, registryId);
      const { source, worktreeCommand, installedVersion, ...models } =
        await surfaceAdapter(target);
      const onPath = launcherOnPath(target, worktreeCommand);
      const { registryVersion } = target;
      const receiptVersion = target.installation?.version;
      const status = availability(target, source);
      const installedOnlyEligible = await installedAdapter(target, cwd).then(
        () => true,
        () => false,
      );
      const distributions = manifest?.distribution;
      const binaryInstall =
        status === "install-required" &&
        distributions?.binary !== undefined &&
        !distributions.npx &&
        !distributions.uvx;
      return {
        id,
        profile,
        name: manifest?.name ?? id,
        registryId,
        ...(full && manifest && { registry: manifest }),
        launcher: {
          command: worktreeCommand ?? launcher,
          onPath,
          source,
          ...(source === "path" && {
            verified: target.detected?.verified ?? false,
          }),
        },
        availability: status,
        installedOnlyEligible,
        ...(target.detectedFrom && {
          detectedFrom: {
            ...target.detectedFrom,
            ...(binaryInstall && {
              installHint: `taube install ${registryId} binary`,
            }),
          },
        }),
        ...(registryId && (await lastCheck(registryId))),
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
  async function surfaceAdapter(target: Target) {
    return discovery
      ? await discovery.discoverModels(target, cwd, probe?.signal)
      : await resolveAdapter(target, cwd, { materialize: false }).then(
          ({ source, command, installedVersion }) => ({
            source,
            worktreeCommand:
              source === "worktree-override" ? command : undefined,
            installedVersion,
          }),
          () => ({
            source: "unavailable" as const,
            worktreeCommand: undefined,
            installedVersion: undefined,
          }),
        );
  }
}

function launcherOnPath(target: Target, worktreeCommand: string | undefined) {
  return worktreeCommand !== undefined
    ? basename(worktreeCommand) === worktreeCommand &&
        Boolean(executableOnPath(worktreeCommand, true))
    : (target.detected?.onPath ??
        Boolean(
          !target.blockedPath &&
            target.argv &&
            executableOnPath(target.launcher, true),
        ));
}
