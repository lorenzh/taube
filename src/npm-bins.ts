import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";
import bundled from "./npm-bins.json" with { type: "json" };
import { type Manifest, registryPackage, writeCacheFile } from "./registry.ts";
import { isRecord } from "./shared/record.ts";

type BinMap = Record<string, string>;
type Cache = Record<string, BinMap>;

function isBinMap(value: unknown): value is BinMap {
  return (
    isRecord(value) &&
    Object.values(value).every((file) => typeof file === "string")
  );
}

async function readCache(path: string): Promise<Cache> {
  try {
    const cache: unknown = JSON.parse(await readFile(path, "utf8"));
    if (isRecord(cache))
      return Object.fromEntries(
        Object.entries(cache).filter((entry): entry is [string, BinMap] =>
          isBinMap(entry[1]),
        ),
      );
  } catch {
    // Missing or malformed cache.
  }
  return {};
}

export async function fetchNpmBins(name: string, version: string) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
  if (!response.ok)
    throw new Error(`npm manifest ${name}@${version}: HTTP ${response.status}`);
  const pkg: unknown = await response.json();
  if (!isRecord(pkg) || pkg.name !== name || pkg.version !== version)
    throw new Error(`Invalid npm manifest for ${name}@${version}.`);
  if (typeof pkg.bin === "string")
    return { [name.slice(name.lastIndexOf("/") + 1)]: pkg.bin };
  if (pkg.bin === undefined) return {};
  if (isBinMap(pkg.bin)) return pkg.bin;
  throw new Error(`Invalid npm bin map for ${name}@${version}.`);
}

export function latestNpmBins(name: string, bins: Record<string, unknown>) {
  const prefix = `${name}@`;
  const latest = Object.keys(bins)
    .filter(
      (key) =>
        key.startsWith(prefix) &&
        /^\d+\.\d+\.\d+$/.test(key.slice(prefix.length)),
    )
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  return latest ? bins[latest] : undefined;
}

export async function cachedNpmBins() {
  const path = join(taubeHome(), "cache", "npm-bins.json");
  const cached: Cache = { ...bundled, ...(await readCache(path)) };
  return cached;
}

export async function refreshNpmBins(entries: Iterable<Manifest>) {
  if (process.env.TAUBE_OFFLINE === "1") return;
  const path = join(taubeHome(), "cache", "npm-bins.json");
  const cached = await cachedNpmBins();
  const missing = new Map<string, Promise<BinMap>>();
  for (const entry of entries) {
    if (!entry.distribution.npx) continue;
    try {
      const { name, version } = registryPackage(entry, "npx");
      const key = `${name}@${version}`;
      if (version && !Object.hasOwn(cached, key) && !missing.has(key))
        missing.set(key, fetchNpmBins(name, version));
    } catch {
      // Unusable package spec.
    }
  }
  const updates: Cache = {};
  await Promise.all(
    [...missing].map(async ([key, request]) => {
      try {
        updates[key] = await request;
      } catch {
        // Listing can still use installed package manifests.
      }
    }),
  );
  if (Object.keys(updates).length) {
    const merged = { ...updates, ...(await readCache(path)) };
    await writeCacheFile(path, JSON.stringify(merged)).catch(() => {});
  }
}
