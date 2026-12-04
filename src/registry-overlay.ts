import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { taubeHome } from "./home.ts";
import {
  catalog,
  isManifest,
  type Manifest,
  object,
  withSnapshot,
} from "./registry.ts";
import bundled from "./registry-overlay.json" with { type: "json" };
import type { Target } from "./targets.ts";

export const targetIdPattern = /^[a-z0-9][a-z0-9_-]*$/;
const legacyAliases = new Map([
  ["codex", "codex-acp"],
  ["claude", "claude-acp"],
  ["grok", "grok-build"],
]);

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

type TaubeFields = {
  aliases?: string[];
  profiles?: string[];
  envFromPath?: Record<string, string>;
  quirks?: string[];
  agentInfoNames?: string[];
  paths?: string[];
  argv?: [string, ...string[]];
};

export type RegistryEntry = Manifest & { "x-taube"?: TaubeFields };
const bundledById = new Map(bundled.map((patch) => [patch.id, patch]));

function bundledTaubeFields(id: string): TaubeFields | undefined {
  return bundledById.get(id)?.["x-taube"];
}

export function bundledProfiles(id: string) {
  return bundledTaubeFields(id)?.profiles;
}

export function targetTaubeFields({ manifest, registryId }: Target) {
  // Legacy launchers can resolve even when their registry entry is unavailable.
  return (
    manifest?.["x-taube"] ??
    (registryId === undefined ? undefined : bundledTaubeFields(registryId))
  );
}

export async function agentInfoHasQuirk(name: string, quirk: string) {
  const { agents } = await registryIndex();
  const matches = (fields: TaubeFields | undefined) =>
    fields?.quirks?.includes(quirk) && fields.agentInfoNames?.includes(name);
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
  return object(value) && strings(Object.values(value));
}

function validTaubeFields(value: unknown): value is TaubeFields {
  if (!object(value)) return false;
  const { aliases, argv, envFromPath, paths } = value;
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
    ["profiles", "quirks", "agentInfoNames"].every(
      (key) => value[key] === undefined || strings(value[key]),
    )
  );
}

function uri(value: unknown) {
  return typeof value === "string" && URL.canParse(value);
}

function validDistribution(value: unknown): boolean {
  if (!object(value) || !Object.keys(value).length) return false;
  return Object.entries(value).every(([kind, spec]) => {
    if (!object(spec)) return false;
    if (kind === "binary") {
      return (
        Object.keys(spec).length > 0 &&
        Object.entries(spec).every(
          ([platform, target]) =>
            /^(?:(?:darwin|windows)-|linux-)(?:aarch64|x86_64)$|^linux-(?:aarch64|x86_64)-musl$/.test(
              platform,
            ) &&
            object(target) &&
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
    (preview === undefined ||
      (object(preview) &&
        Object.keys(preview).every(
          (key) => key === "version" || key === "distribution",
        ) &&
        typeof preview.version === "string" &&
        /^\d+\.\d+\.\d+(?:-preview\.\d+)?$/.test(preview.version) &&
        validDistribution(preview.distribution)))
  );
}

function isFullEntry(value: unknown): value is Manifest {
  return (
    object(value) &&
    (value.id === "dimcode" || uri(value.license_url)) &&
    isManifest(value) &&
    Boolean(value.name.length && value.description.length) &&
    validMetadata(value) &&
    validDistribution(value.distribution)
  );
}

function mergeFields(base: unknown, patch: unknown): unknown {
  if (!object(base) || !object(patch)) return patch;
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
): RegistryEntry {
  return mergeFields(base, patch) as RegistryEntry;
}

function applyBundled(manifest: Manifest, official: boolean): RegistryEntry {
  const { "x-taube": _metadata, ...base } = manifest as RegistryEntry;
  const patch = official ? bundledById.get(manifest.id) : undefined;
  return patch ? applyPatch(base, patch) : base;
}

async function readOverlay(warnings: string[]) {
  const path = join(taubeHome(), "registry.json");
  try {
    const entries: unknown = JSON.parse(await readFile(path, "utf8"));
    if (Array.isArray(entries)) return entries as unknown[];
    warnings.push(`Expected an array in ${path}.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      warnings.push(`Could not read registry overlay in ${path}.`);
  }
  return [];
}

export async function registryIndex({ forDispatch = true } = {}) {
  const official = await catalog({ forDispatch });
  const warnings = official.warning ? [official.warning] : [];
  const base =
    !forDispatch && official.warning && !process.env.TAUBE_REGISTRY_FILE
      ? await withSnapshot(official.agents)
      : official.agents;
  const officialIds = new Set(base.map(({ id }) => id));
  const agents = new Map(
    base.map((entry) => [entry.id, applyBundled(entry, true)]),
  );
  const candidates = new Map<
    string,
    {
      entry: RegistryEntry;
      patch: Record<string, unknown>;
      full: boolean;
    }
  >();
  const patches = new Map<string, Record<string, unknown>>();
  const errors = new Map<string, string>();
  const userEntries = new Set<string>();
  const seen = new Set<string>();
  for (const [offset, patch] of (await readOverlay(warnings)).entries()) {
    if (
      !object(patch) ||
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
      ? applyPatch(existing, patch)
      : full
        ? (patch as RegistryEntry)
        : undefined;
    if (
      seen.has(id) ||
      !entry ||
      !isManifest(entry) ||
      !entry.name.length ||
      !entry.description.length ||
      !validMetadata(patch) ||
      (patch.distribution !== undefined &&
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
  let rejected: boolean;
  do {
    rejected = false;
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
    warning: warnings.join(" ") || undefined,
    registered(manifest: Manifest) {
      const userPatch = patches.get(manifest.id);
      const base = applyBundled(manifest, officialIds.has(manifest.id));
      return userPatch ? applyPatch(base, userPatch) : base;
    },
  };
}

export function canonical(id: string, aliases: ReadonlyMap<string, string>) {
  return aliases.get(id) ?? legacyAliases.get(id) ?? id;
}
