import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { taubeHome } from "./home.ts";
import { isRecord } from "./shared/record.ts";

const index =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const cacheTtlMs = 60 * 60 * 1000;
const retryDelayMs = 5 * 60 * 1000;
const fetchTimeoutMs = 3000;
const fetchTimeoutMessage = `Fetch timed out after ${fetchTimeoutMs / 1000} seconds.`;
const fetchCodePattern = "[A-Z][A-Z0-9_]{1,31}";
const fetchCode = new RegExp(`^${fetchCodePattern}$`);
const cachedFailurePattern = new RegExp(
  `^(?:Fetch failed(?: \\(${fetchCodePattern}\\))?\\.|Registry HTTP \\d{3})$`,
);
const malformedJson = "Malformed ACP registry JSON.";
const unsupportedIndex = "Unsupported ACP registry index.";
const invalidEntry = "Invalid ACP registry entry.";

export type Manifest = {
  id: string;
  version: string;
  name: string;
  description: string;
  distribution: Record<string, unknown>;
};

export function isManifest(
  entry: unknown,
  idPattern = /^[a-z][a-z0-9-]*$/,
): entry is Manifest {
  return (
    isRecord(entry) &&
    typeof entry.id === "string" &&
    idPattern.test(entry.id) &&
    typeof entry.name === "string" &&
    typeof entry.description === "string" &&
    typeof entry.version === "string" &&
    /^\d+\.\d+\.\d+$/.test(entry.version) &&
    isRecord(entry.distribution)
  );
}

export function newerVersion(current: string, installed: string) {
  return current.localeCompare(installed, "en", { numeric: true }) > 0;
}

function parseIndex(text: string): Manifest[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(malformedJson);
  }
  if (
    !isRecord(data) ||
    data.version !== "1.0.0" ||
    !Array.isArray(data.agents)
  )
    throw new Error(unsupportedIndex);
  const ids = new Set<string>();
  for (const entry of data.agents) {
    if (!isManifest(entry) || ids.has(entry.id)) throw new Error(invalidEntry);
    ids.add(entry.id);
  }
  return data.agents;
}

function describeFetchFailure(error: unknown) {
  if (isRecord(error)) {
    if (error.name === "TimeoutError") return fetchTimeoutMessage;
    const causeCode = isRecord(error.cause) ? error.cause.code : undefined;
    for (const code of [causeCode, error.code]) {
      if (typeof code === "string" && fetchCode.test(code))
        return `Fetch failed (${code}).`;
    }
  }
  return "Fetch failed.";
}

export async function fetchRegistry() {
  const onFetchFailure = (error: unknown): never => {
    throw new Error(describeFetchFailure(error));
  };
  const response = await fetch(index, {
    signal: AbortSignal.timeout(fetchTimeoutMs),
  }).catch(onFetchFailure);
  if (!response.ok) throw new Error(`Registry HTTP ${response.status}`);
  const text = await response.text().catch(onFetchFailure);
  return { text, agents: parseIndex(text) };
}

async function readTimedFile(path: string) {
  const file = await open(path, "r");
  try {
    const text = await file.readFile("utf8");
    const age = Date.now() - (await file.stat()).mtimeMs;
    return { text, age };
  } finally {
    await file.close();
  }
}

export async function writeCacheFile(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}`;
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function withSnapshot(agents: Manifest[]): Promise<Manifest[]> {
  const { snapshot } = await import("./registry-snapshot.ts");
  const ids = new Set(agents.map(({ id }) => id));
  return [...agents, ...snapshot.agents.filter(({ id }) => !ids.has(id))];
}

async function fetchCatalog(
  path: string,
  forUpdate: boolean,
): Promise<Catalog> {
  if (process.env.TAUBE_OFFLINE === "1") throw new Error("Offline mode.");
  const failurePath = `${path}.error`;
  const failure = await readTimedFile(failurePath).catch(() => undefined);
  // Older versions cached raw fetch errors, which can include private data.
  if (
    failure &&
    failure.age < retryDelayMs &&
    (cachedFailurePattern.test(failure.text) ||
      [
        fetchTimeoutMessage,
        malformedJson,
        unsupportedIndex,
        invalidEntry,
      ].includes(failure.text))
  )
    throw new Error(failure.text);
  const { text, agents } = await fetchRegistry().catch(async (error: Error) => {
    await writeCacheFile(failurePath, error.message).catch(() => {});
    throw error;
  });
  if (!forUpdate) {
    const { refreshNpmBins } = await import("./npm-bins.ts");
    await refreshNpmBins(agents);
  }
  try {
    await writeCacheFile(path, text);
  } catch {
    return { agents, warning: "Could not cache the ACP registry." };
  }
  return { agents };
}

type Catalog = { agents: Manifest[]; warning?: string };
export async function catalog({
  forDispatch = false,
  forUpdate = false,
} = {}): Promise<Catalog> {
  const path = join(taubeHome(), "registry-v1.json");
  const local = process.env.TAUBE_REGISTRY_FILE;
  let cached: Manifest[] | undefined;
  try {
    if (local) return { agents: parseIndex(await readFile(local, "utf8")) };
    try {
      const { text, age } = await readTimedFile(path);
      cached = parseIndex(text);
      if (!forDispatch && !forUpdate && age < cacheTtlMs)
        return { agents: cached };
    } catch {
      /* Refresh a missing or invalid cache. */
    }
    if (forDispatch) return { agents: await withSnapshot(cached ?? []) };
    return await fetchCatalog(path, forUpdate);
  } catch (error) {
    return {
      agents: cached ?? [],
      warning:
        (cached ? "Using stale registry. " : "Registry unavailable. ") +
        (error as Error).message,
    };
  }
}

let platform: string;
export function platformKey() {
  if (platform) return platform;
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch =
    process.arch === "x64"
      ? "x86_64"
      : process.arch === "arm64"
        ? "aarch64"
        : process.arch;
  const header =
    process.platform === "linux"
      ? (
          process.report.getReport() as {
            header: { glibcVersionRuntime?: string };
          }
        ).header
      : undefined;
  platform = [
    os,
    arch,
    ...(header && !header.glibcVersionRuntime ? ["musl"] : []),
  ].join("-");
  return platform;
}

export function distribution(entry: Manifest, kind: string) {
  const group = entry.distribution[kind];
  const value =
    kind === "binary" && isRecord(group) ? group[platformKey()] : group;
  if (!isRecord(value))
    throw new Error(
      `No ${kind} distribution for ${entry.id} on ${platformKey()}.`,
    );
  const { args = [], env = {} } = value;
  if (
    !Array.isArray(args) ||
    !args.every((x) => typeof x === "string" && !x.includes("\0")) ||
    !isRecord(env) ||
    Object.entries(env).some(
      ([k, v]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
        typeof v !== "string" ||
        v.includes("\0"),
    )
  )
    throw new Error("Invalid registry arguments or environment.");
  return { value, args: args as string[], env: env as Record<string, string> };
}

export function binaryMember(cmd: unknown) {
  if (typeof cmd !== "string") throw new Error("Missing binary cmd.");
  const path = cmd.replace(/^\.\//, "");
  if (!path.split("/").every((p) => /^[A-Za-z0-9_+-][A-Za-z0-9._+-]*$/.test(p)))
    throw new Error("Invalid binary cmd.");
  return path;
}

export function binaryDistribution(entry: Manifest) {
  const { value } = distribution(entry, "binary");
  const member = binaryMember(value.cmd);
  if (typeof value.archive !== "string")
    throw new Error("Missing archive URL.");
  const url = new URL(value.archive);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("Binary downloads require HTTPS or loopback HTTP.");
  const { sha256 } = value;
  if (
    sha256 !== undefined &&
    (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256))
  )
    throw new Error("Invalid archive SHA-256.");
  return { sha256, member, url };
}

export function registryPackage(entry: Manifest, kind: "npx" | "uvx") {
  const { value } = distribution(entry, kind);
  const pkg = value.package;
  const match =
    typeof pkg === "string" &&
    (kind === "npx"
      ? /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(\d+\.\d+\.\d+))?$/
      : /^([a-z0-9][a-z0-9._-]*)(?:(?:==|@)(\d+\.\d+\.\d+))?$/i
    ).exec(pkg);
  if (!match)
    throw new Error("Registry package must pin the exact advertised version.");
  return { name: match[1], spec: pkg as string, version: match[2] };
}

export function pinnedPackage(entry: Manifest, kind: "npx" | "uvx") {
  const pkg = registryPackage(entry, kind);
  if (pkg.version !== entry.version)
    throw new Error("Registry package must pin the exact advertised version.");
  return pkg;
}
