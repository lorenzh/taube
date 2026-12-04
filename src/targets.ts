import { basename, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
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
import {
  detectPathAdapter,
  indexPathExecutables,
  type PathAdapter,
} from "./path-adapter.ts";
import { object, registryPackage } from "./registry.ts";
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
    effortOption: "reasoning_effort",
  },
  {
    id: "claude",
    registryId: "claude-acp",
    launcher: "claude-agent-acp",
    legacyNpx: "@agentclientprotocol/claude-agent-acp@0.95.0",
    pathArgs: [],
    effortOption: "effort",
  },
  {
    id: "grok",
    registryId: "grok-build",
    launcher: "grok",
    pathArgs: ["agent", "stdio"],
    effortOption: "reasoning_effort",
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
  effortOption?: string;
  registryId?: string;
  manifest?: RegistryEntry;
  detected?: PathAdapter;
  installation?: Registration["installation"];
  argv?: [string, ...string[]];
  configError?: string;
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
  const registryId = canonical(id, index.aliases);
  return index.aliases.has(id) || !index.agents.has(registryId)
    ? registryId
    : id;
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

async function registryTarget(
  index: RegistryIndex,
  { id, manifest: registered, installation, configError }: Registration,
  typedId?: string,
  lookup?: Awaited<ReturnType<typeof indexPathExecutables>>,
): Promise<Target> {
  const compat: Target | undefined = builtinTargets.find(
    (t) => t.registryId === id,
  );
  const manifest = registered
    ? index.registered(registered)
    : index.agents.get(id);
  const argv = manifest?.["x-taube"]?.argv;
  const profiles =
    manifest?.["x-taube"]?.profiles ?? (compat && bundledProfiles(id));
  const detected =
    manifest && !argv ? await detectPathAdapter(manifest, lookup) : undefined;
  return {
    ...compat,
    legacyNpx:
      registered || installation || configError ? undefined : compat?.legacyNpx,
    id: compat?.id ?? id,
    typedId,
    profile: profiles?.[0] ?? id,
    profiles,
    registryId: id,
    manifest,
    installation,
    configError: index.errors.get(id) ?? configError,
    detected,
    argv,
    launcher: argv?.[0] ?? detected?.name ?? compat?.launcher ?? id,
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
  const registryId = index.errors.has(id) ? id : resolvedRegistryId(id, index);
  const selected = await (forListing ? registrationForListing : registration)(
    registryId,
  );
  if (
    selected ||
    index.agents.has(registryId) ||
    index.errors.has(registryId) ||
    builtinTargets.some((t) => t.registryId === registryId)
  )
    return registryTarget(index, selected ?? { id: registryId }, id);
  if (required) throw unknownTarget(id, index);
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
    const lookup = index.agents.size ? await indexPathExecutables() : undefined;
    const legacy = new Map<string, Registration>(
      builtinTargets.map((t) => [t.registryId, { id: t.registryId }]),
    );
    for (const record of records) {
      if (!explicitOverlayArgv(record.id, index)) legacy.set(record.id, record);
    }
    for (const id of index.errors.keys()) {
      if (!legacy.has(id)) legacy.set(id, { id });
    }
    for (const record of legacy.values()) {
      const target = await registryTarget(index, record, undefined, lookup);
      selected.set(target.id, target);
    }
    for (const target of configured) {
      if (!explicitOverlayArgv(target.id, index))
        selected.set(target.id, target);
    }
    const available = await Promise.all(
      [...index.agents.values()].map(async ({ id }) => {
        if (legacy.has(id) || selected.has(id)) return;
        const target = await registryTarget(index, { id }, undefined, lookup);
        if (target.detected || target.argv || index.userEntries.has(id))
          return target;
      }),
    );
    const discovered = available
      .filter((target) => target !== undefined)
      .sort(
        (a, b) =>
          Number(b.id === b.detected?.name) - Number(a.id === a.detected?.name),
      );
    for (const target of discovered) {
      // The registry can publish two IDs for the same installed distribution.
      const duplicate =
        !selected.has(target.id) &&
        target.detected &&
        [...selected.values()].some(
          (existing) =>
            existing.detected?.command === target.detected?.command &&
            isDeepStrictEqual(
              existing.manifest?.distribution,
              target.manifest?.distribution,
            ),
        );
      if (!duplicate) selected.set(target.id, target);
    }
  }
  const entries = await Promise.all(
    [...selected.values()].map(async (target) => {
      const {
        id,
        profile = target.registryId ?? id,
        effortOption,
        launcher,
      } = target;
      const onPath =
        target.argv || target.pathArgs
          ? Boolean(executableOnPath(launcher, true))
          : Boolean(target.detected);
      const auth = await readAuth(id, target.registryId);
      const { source, ...models } = discovery
        ? await discovery.discoverModels(target, cwd, probe?.signal)
        : await resolveAdapter(target, cwd).then(
            ({ source, installedVersion }) => ({
              source,
              ...(installedVersion && { installedVersion }),
            }),
            () => ({ source: "unavailable" as const }),
          );
      return {
        id,
        profile,
        effortOption,
        ...(target.manifest && { registry: target.manifest }),
        launcher: { command: launcher, onPath, source },
        ...(target.configError && { configError: target.configError }),
        ...auth,
        ...models,
      };
    }),
  );
  return { targets: entries, ...(registryWarning && { registryWarning }) };
}
