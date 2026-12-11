import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { taubeHome } from "./home.ts";
import {
  catalog,
  isManifest,
  type Manifest,
  withSnapshot,
  writeCacheFile,
} from "./registry.ts";
import bundled from "./registry-overlay.json" with { type: "json" };
import { isRecord } from "./shared/record.ts";
import type { Target } from "./targets.ts";

export const targetIdPattern = /^[a-z0-9][a-z0-9_-]*$/;
// Keep the record and auth-cache keys that v0.2.0 uses.
const legacyAliases = new Map(
  bundled.flatMap(({ id, "x-taube": { aliases } }) =>
    (aliases ?? [])
      .filter((alias) => ["codex", "claude", "grok"].includes(alias))
      .map((alias) => [alias, id] as const),
  ),
);
const recordIds = new Map([...legacyAliases].map(([alias, id]) => [id, alias]));

export function recordTargetId(id: string) {
  return recordIds.get(id) ?? id;
}

export function reservedTargetId(id: string) {
  return legacyAliases.has(id) || id === "grok-build";
}

function literalArgv(value: unknown): value is [string, ...string[]] {
  return (
    strings(value) &&
    Boolean(value[0]?.trim()) &&
    (!/[\\/]/.test(value[0]) || isAbsolute(value[0]))
  );
}

type PinOverrides = {
  distribution: Manifest["distribution"];
  version?: string;
};

type TaubeFields = {
  aliases?: string[];
  profiles?: string[];
  envFromPath?: Record<string, string>;
  quirks?: string[];
  agentInfoNames?: string[];
  paths?: string[];
  requires?: Requirements;
  retired?: boolean;
  argv?: [string, ...string[]];
  pinOverrides?: PinOverrides;
};

type Requirements = { commands: string[] };
export type RegistryEntry = Manifest & {
  requires?: Requirements;
  "x-taube"?: TaubeFields;
};
const bundledById = new Map(bundled.map((patch) => [patch.id, patch]));

function bundledTaubeFields(id: string): TaubeFields | undefined {
  return bundledById.get(id)?.["x-taube"] as TaubeFields | undefined;
}

export function targetTaubeFields({ manifest, registryId }: Target) {
  // A recorded launcher can outlive its registry entry.
  return (
    manifest?.["x-taube"] ??
    (registryId === undefined ? undefined : bundledTaubeFields(registryId))
  );
}

export async function agentInfoHasQuirk(name: string, quirk: string) {
  const { agents } = await registryIndex();
  const matches = (
    fields: Pick<TaubeFields, "quirks" | "agentInfoNames"> | undefined,
  ) => fields?.quirks?.includes(quirk) && fields.agentInfoNames?.includes(name);
  return (
    [...agents.values()].some((entry) => matches(entry["x-taube"])) ||
    bundled.some((patch) => !agents.has(patch.id) && matches(patch["x-taube"]))
  );
}

function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && !item.includes("\0"))
  );
}

function stringMap(value: unknown) {
  return isRecord(value) && strings(Object.values(value));
}

function validCommands(commands: unknown): commands is string[] {
  return (
    strings(commands) &&
    commands.length > 0 &&
    commands.every((command) => /^[a-z0-9_][a-z0-9._+-]*$/i.test(command)) &&
    new Set(commands).size === commands.length
  );
}

function validRequires(value: unknown) {
  return isRecord(value) && validCommands(value.commands);
}

export function requiredCommands(entry: RegistryEntry) {
  const commands =
    entry.requires?.commands ?? entry["x-taube"]?.requires?.commands;
  return validCommands(commands) ? commands : [];
}

function validTaubeFields(value: unknown): value is TaubeFields {
  if (!isRecord(value)) return false;
  const { aliases, argv, envFromPath, paths, pinOverrides, requires, retired } =
    value;
  return (
    (aliases === undefined ||
      (strings(aliases) &&
        aliases.every((alias) => targetIdPattern.test(alias)) &&
        new Set(aliases).size === aliases.length)) &&
    (argv === undefined || literalArgv(argv)) &&
    (paths === undefined ||
      (strings(paths) &&
        paths.every((path) => isAbsolute(path) || /^~[/\\]./.test(path)))) &&
    (envFromPath === undefined || stringMap(envFromPath)) &&
    (requires === undefined || validRequires(requires)) &&
    (retired === undefined || typeof retired === "boolean") &&
    (pinOverrides === undefined ||
      (isRecord(pinOverrides) &&
        Object.keys(pinOverrides).every(
          (key) => key === "distribution" || key === "version",
        ) &&
        isRecord(pinOverrides.distribution) &&
        (pinOverrides.version === undefined ||
          typeof pinOverrides.version === "string"))) &&
    ["profiles", "quirks", "agentInfoNames"].every(
      (key) => value[key] === undefined || strings(value[key]),
    )
  );
}

function uri(value: unknown) {
  return typeof value === "string" && URL.canParse(value);
}

function validDistribution(value: unknown): boolean {
  if (!isRecord(value) || !Object.keys(value).length) return false;
  return Object.entries(value).every(([kind, spec]) => {
    if (!isRecord(spec)) return false;
    if (kind === "binary") {
      return (
        Object.keys(spec).length > 0 &&
        Object.entries(spec).every(
          ([platform, target]) =>
            /^(?:(?:darwin|windows)-|linux-)(?:aarch64|x86_64)$|^linux-(?:aarch64|x86_64)-musl$/.test(
              platform,
            ) &&
            isRecord(target) &&
            uri(target.archive) &&
            typeof target.cmd === "string" &&
            (target.sha256 === undefined ||
              (typeof target.sha256 === "string" &&
                /^[a-f0-9]{64}$/i.test(target.sha256))) &&
            validLaunchFields(target, ["archive", "cmd", "sha256"]),
        )
      );
    }
    return (
      (kind === "npx" || kind === "uvx") &&
      typeof spec.package === "string" &&
      spec.package.length > 0 &&
      validLaunchFields(spec, ["package"])
    );
  });
}

function validLaunchFields(spec: Record<string, unknown>, fields: string[]) {
  return (
    Object.keys(spec).every(
      (key) => fields.includes(key) || key === "args" || key === "env",
    ) &&
    (spec.args === undefined || strings(spec.args)) &&
    (spec.env === undefined || stringMap(spec.env))
  );
}

function validMetadata(entry: Record<string, unknown>) {
  const { preview } = entry;
  return (
    ["repository", "website", "license_url"].every(
      (key) => entry[key] === undefined || uri(entry[key]),
    ) &&
    ["icon", "license"].every(
      (key) => entry[key] === undefined || typeof entry[key] === "string",
    ) &&
    (entry.authors === undefined || strings(entry.authors)) &&
    (entry.requires === undefined || validRequires(entry.requires)) &&
    (preview === undefined ||
      (isRecord(preview) &&
        Object.keys(preview).every(
          (key) => key === "version" || key === "distribution",
        ) &&
        typeof preview.version === "string" &&
        /^\d+\.\d+\.\d+(?:-preview\.\d+)?$/.test(preview.version) &&
        validDistribution(preview.distribution)))
  );
}

function localDistribution(entry: RegistryEntry) {
  return (
    literalArgv(entry["x-taube"]?.argv) &&
    Object.keys(entry.distribution).length === 0
  );
}

function isFullEntry(value: unknown): value is RegistryEntry {
  return (
    isRecord(value) &&
    isManifest(value, targetIdPattern) &&
    Boolean(value.name.length && value.description.length) &&
    validMetadata(value) &&
    (localDistribution(value) ||
      (isManifest(value) &&
        (value.id === "dimcode" ||
          ("license_url" in value && uri(value.license_url))) &&
        validDistribution(value.distribution)))
  );
}

function mergeFields(base: unknown, patch: unknown): unknown {
  if (!isRecord(base) || !isRecord(patch)) return patch;
  return {
    ...base,
    ...Object.fromEntries(
      Object.entries(patch).map(([key, value]) => [
        key,
        mergeFields(Object.hasOwn(base, key) ? base[key] : undefined, value),
      ]),
    ),
  };
}

function applyPatch(
  base: Manifest,
  patch: Record<string, unknown>,
  full = false,
): RegistryEntry {
  const entry = mergeFields(base, patch) as RegistryEntry;
  if (full) entry.distribution = patch.distribution as Manifest["distribution"];
  return entry;
}

function applicableDistributionOverrides(
  base: Manifest["distribution"],
  overrides: Manifest["distribution"],
): Manifest["distribution"] {
  const applicable: Manifest["distribution"] = {};
  for (const [kind, spec] of Object.entries(overrides)) {
    if (kind === "binary" && isRecord(spec)) {
      const basePlatforms = base.binary;
      const platforms = Object.fromEntries(
        Object.entries(spec).filter(
          ([platform, target]) =>
            (isRecord(basePlatforms) &&
              Object.hasOwn(basePlatforms, platform)) ||
            validDistribution({ binary: { [platform]: target } }),
        ),
      );
      if (Object.keys(platforms).length) applicable.binary = platforms;
    } else if (
      (kind === "npx" || kind === "uvx") &&
      (Object.hasOwn(base, kind) || validDistribution({ [kind]: spec }))
    ) {
      applicable[kind] = spec;
    }
  }
  return applicable;
}

function refreshPin(
  entry: RegistryEntry,
  fields: TaubeFields | undefined,
  partial: Record<string, unknown> | undefined,
): RegistryEntry {
  const distribution = partial?.distribution;
  // Keep the explicit patch so a later refresh can replace inherited values.
  const overrides =
    fields?.pinOverrides ??
    (isRecord(distribution)
      ? {
          distribution,
          ...(typeof partial?.version === "string" && {
            version: partial.version,
          }),
        }
      : undefined);
  if (!overrides) return fields ? { ...entry, "x-taube": fields } : entry;

  const applicable = applicableDistributionOverrides(
    entry.distribution,
    overrides.distribution,
  );
  // Use the catalog version when every saved distribution override is inactive.
  const useSavedVersion =
    Object.keys(applicable).length > 0 ||
    Object.keys(overrides.distribution).length === 0;
  return {
    ...applyPatch(entry, {
      distribution: applicable,
      ...(useSavedVersion && overrides.version !== undefined
        ? { version: overrides.version }
        : {}),
    }),
    "x-taube": { ...fields, pinOverrides: overrides },
  };
}

function applyBundled(manifest: Manifest, official: boolean): RegistryEntry {
  const { "x-taube": _metadata, ...base } = manifest as RegistryEntry;
  const patch = official ? bundledById.get(manifest.id) : undefined;
  return patch ? applyPatch(base, patch) : base;
}

function overlayPath() {
  return join(taubeHome(), "registry.json");
}

async function readOverlay(warnings?: string[]) {
  const path = overlayPath();
  let entries: unknown;
  try {
    entries = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    const message = `Could not read registry overlay in ${path}.`;
    if (!warnings) throw new Error(message, { cause: error });
    warnings.push(message);
    return [];
  }
  if (Array.isArray(entries)) return entries as unknown[];
  const message = `Expected an array in ${path}.`;
  if (!warnings) throw new Error(message);
  warnings.push(message);
  return [];
}

async function officialEntries(forDispatch: boolean, forUpdate = false) {
  const official = await catalog({ forDispatch, forUpdate });
  const base =
    !forDispatch && !forUpdate && !process.env.TAUBE_REGISTRY_FILE
      ? await withSnapshot(official.agents)
      : official.agents;
  return { base, warning: official.warning };
}

export async function registryIndex({
  forDispatch = true,
  forUpdate = false,
} = {}) {
  const { base, warning } = await officialEntries(forDispatch, forUpdate);
  const warnings = warning ? [warning] : [];
  const index = mergeRegistry(base, await readOverlay(warnings), warnings);
  return { ...index, warning: warnings.join(" ") || undefined };
}

type OverlayCandidate = {
  entry: RegistryEntry;
  patch: Record<string, unknown>;
  full: boolean;
};
function overlayCandidates(
  agents: Map<string, RegistryEntry>,
  overlay: unknown[],
  warnings: string[],
  errors: Map<string, string>,
) {
  const candidates = new Map<string, OverlayCandidate>();
  const seen = new Set<string>();
  for (const [offset, patch] of overlay.entries()) {
    if (
      !isRecord(patch) ||
      typeof patch.id !== "string" ||
      !targetIdPattern.test(patch.id)
    ) {
      warnings.push(
        `Invalid registry overlay entry at position ${offset + 1}.`,
      );
      continue;
    }
    const { id, "x-taube": fields } = patch;
    const existing = agents.get(id);
    const full = isFullEntry(patch);
    const entry = existing
      ? applyPatch(existing, patch, full)
      : full
        ? (patch as RegistryEntry)
        : undefined;
    if (
      seen.has(id) ||
      !entry ||
      !isManifest(entry, targetIdPattern) ||
      !entry.name.length ||
      !entry.description.length ||
      !validMetadata(patch) ||
      (patch.distribution !== undefined &&
        !localDistribution(entry) &&
        !validDistribution(entry.distribution)) ||
      (fields !== undefined && !validTaubeFields(fields)) ||
      legacyAliases.has(id) ||
      (entry["x-taube"]?.argv && reservedTargetId(id))
    ) {
      seen.add(id);
      errors.set(id, `Invalid registry overlay entry for ${id}.`);
      continue;
    }
    seen.add(id);
    candidates.set(id, { entry, patch, full });
  }
  return candidates;
}

function rejectAliasConflicts(
  agents: Map<string, RegistryEntry>,
  candidates: Map<string, OverlayCandidate>,
  errors: Map<string, string>,
  officialIds: Set<string>,
) {
  let rejected: boolean;
  do {
    rejected = false;
    const claims = aliasClaims(agents, candidates, errors);
    for (const [id, { entry }] of candidates) {
      if (errors.has(id)) continue;
      if (
        claims.has(id) ||
        entry["x-taube"]?.aliases?.some(
          (alias) =>
            officialIds.has(alias) ||
            (claims.get(alias)?.size ?? 0) > 1 ||
            (reservedTargetId(alias) && legacyAliases.get(alias) !== id),
        )
      ) {
        errors.set(id, `Invalid registry overlay entry for ${id}.`);
        rejected = true;
      }
    }
  } while (rejected);
}

function aliasClaims(
  agents: Map<string, RegistryEntry>,
  candidates: Map<string, OverlayCandidate>,
  errors: Map<string, string>,
) {
  const claims = new Map<string, Set<string>>();
  const merged = new Map(agents);
  for (const [id, { entry }] of candidates) {
    if (!errors.has(id)) merged.set(id, entry);
  }
  for (const [id, entry] of merged) {
    for (const alias of entry["x-taube"]?.aliases ?? []) {
      const owners = claims.get(alias) ?? new Set<string>();
      owners.add(id);
      claims.set(alias, owners);
    }
  }
  return claims;
}

function mergeRegistry(
  base: Manifest[],
  overlay: unknown[],
  warnings: string[] = [],
) {
  const officialIds = new Set(base.map(({ id }) => id));
  const official = new Map(
    base.map((entry) => [entry.id, applyBundled(entry, true)]),
  );
  const agents = new Map(official);
  const patches = new Map<string, Record<string, unknown>>();
  const errors = new Map<string, string>();
  const userEntries = new Set<string>();
  const candidates = overlayCandidates(agents, overlay, warnings, errors);
  rejectAliasConflicts(agents, candidates, errors, officialIds);
  for (const [id, { entry, patch, full }] of candidates) {
    if (errors.has(id)) continue;
    agents.set(id, entry);
    patches.set(id, patch);
    if (full) userEntries.add(id);
  }
  const aliases = new Map<string, string>();
  for (const [id, entry] of agents)
    for (const alias of entry["x-taube"]?.aliases ?? [])
      if (!agents.has(alias)) aliases.set(alias, id);
  for (const [alias, id] of legacyAliases)
    if (agents.has(id)) aliases.set(alias, id);
  return {
    agents,
    aliases,
    errors,
    userEntries,
    official,
    patches,
    registered(manifest: Manifest) {
      const userPatch = patches.get(manifest.id);
      const base = applyBundled(
        manifest,
        officialIds.has(manifest.id) || recordIds.has(manifest.id),
      );
      return userPatch
        ? applyPatch(base, userPatch, userEntries.has(manifest.id))
        : base;
    },
  };
}

export function canonical(id: string, aliases: ReadonlyMap<string, string>) {
  return aliases.get(id) ?? legacyAliases.get(id) ?? id;
}

function overlayId(entry: unknown) {
  return isRecord(entry) ? entry.id : undefined;
}

function localEntry(id: string, argv: [string, ...string[]]): RegistryEntry {
  return {
    id,
    name: id,
    description: "Local ACP adapter",
    version: "0.0.0",
    distribution: {},
    "x-taube": { argv },
  };
}

async function migrateConfig(
  overlay: unknown[],
  aliases: ReadonlyMap<string, string>,
  editedId: string,
) {
  const marker = join(taubeHome(), "registry-config-migrated");
  try {
    await stat(marker);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { readAgentConfig } = await import("./adapter.ts");
  const config = await readAgentConfig(join(taubeHome(), "config.json"));
  const existing = new Set(overlay.map(overlayId));
  for (const [id, agent] of Object.entries(config ?? {})) {
    if (
      id === editedId ||
      existing.has(id) ||
      !targetIdPattern.test(id) ||
      reservedTargetId(id) ||
      aliases.has(id) ||
      !isRecord(agent) ||
      Object.keys(agent).length !== 1 ||
      !literalArgv(agent.argv)
    )
      continue;
    overlay.push(localEntry(id, agent.argv));
  }
  return marker;
}

export async function editRegistry(
  action: "add" | "remove",
  requested: string,
  argv?: string[],
) {
  if (!targetIdPattern.test(requested)) throw new Error("Invalid registry ID.");
  let local: RegistryEntry | undefined;
  if (argv !== undefined) {
    if (!literalArgv(argv))
      throw new Error(
        "--argv needs an absolute executable path or a PATH command.",
      );
    if (reservedTargetId(requested))
      throw new Error(`Target ID ${requested} is reserved.`);
    local = localEntry(requested, argv);
  }

  const { base } = await officialEntries(
    action !== "add" || local !== undefined,
  );
  const {
    registrationForListing,
    removeReceiptManifest,
    withAdapterStateLock,
  } = await import("./install.ts");
  return withAdapterStateLock(".registry", async () => {
    const current = await readOverlay();
    const index = mergeRegistry(base, current);
    const id =
      local ||
      (action === "remove" &&
        current.some((item) => overlayId(item) === requested))
        ? requested
        : canonical(requested, index.aliases);
    const next = current.filter((entry) => overlayId(entry) !== id);
    if (action === "remove") {
      return removeEntry(id, next, current.length === next.length);
    }
    return addEntry(id, next, index);
  });
  async function addEntry(
    id: string,
    next: unknown[],
    index: ReturnType<typeof mergeRegistry>,
  ) {
    if (local && index.aliases.has(id))
      throw new Error(
        `Target ID ${id} is a registry alias for ${index.aliases.get(id)}.`,
      );
    const entry = local ?? index.official.get(id);
    if (!entry) {
      const { unknownTarget } = await import("./targets.ts");
      throw await unknownTarget(requested, index);
    }
    const pin =
      local ??
      refreshPin(
        entry,
        index.agents.get(id)?.["x-taube"],
        index.userEntries.has(id) ? undefined : index.patches.get(id),
      );
    if (!isFullEntry(pin)) throw new Error(`Invalid registry entry for ${id}.`);
    next.push(pin);
    const effective = mergeRegistry(base, next);
    const error = effective.errors.get(id);
    if (error) throw new Error(error);
    await withAdapterStateLock(id, () => save(next, id, effective.aliases));
    return { id, version: pin.version };
  }

  async function removeEntry(id: string, next: unknown[], unchanged: boolean) {
    return withAdapterStateLock(id, async () => {
      const receipt = await registrationForListing(id);
      if (unchanged && !receipt?.manifest)
        throw new Error(`No user registry entry for ${requested}.`);
      if (receipt?.manifest && receipt.configError)
        throw new Error(receipt.configError);
      await save(next, id, mergeRegistry(base, next).aliases);
      if (receipt) await removeReceiptManifest(receipt);
      return { id };
    });
  }
  async function save(
    next: unknown[],
    id: string,
    aliases: ReadonlyMap<string, string>,
  ) {
    const marker = await migrateConfig(next, aliases, id);
    await writeCacheFile(overlayPath(), `${JSON.stringify(next, null, 2)}\n`);
    if (marker) await writeCacheFile(marker, "");
  }
}
