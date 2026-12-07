import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

export const requiredVersionFiles: readonly string[] = [
  "package.json",
  ...["codex", "claude", "grok"].map(
    (host) => `plugins/taube/.${host}-plugin/plugin.json`,
  ),
];

const pluginManifest = /^plugins\/(?:[^/]+\/)*\.[^/]+-plugin\/plugin\.json$/;
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
type Version = [bigint, bigint, bigint];

export function isPluginManifest(path: string): boolean {
  return pluginManifest.exec(path)?.[0] === path;
}

function parseVersion(value: string): Version {
  const match = stableVersion.exec(value);
  if (match?.[0] !== value) {
    throw new Error(`Expected X.Y.Z, found ${JSON.stringify(value)}`);
  }
  return [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])];
}

export type ReleaseKind = "patch" | "minor" | "major";

export function patchVersion(base: string): string {
  return nextVersion(base, "patch");
}

export function nextVersion(base: string, kind: ReleaseKind): string {
  const [major, minor, patch] = parseVersion(base);
  if (kind === "major") return `${major + 1n}.0.0`;
  if (kind === "minor") return `${major}.${minor + 1n}.0`;
  return `${major}.${minor}.${patch + 1n}`;
}

function findManifests(directory: string): string[] {
  const manifests: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (isPluginManifest(path)) {
      manifests.push(path);
    } else if (entry.isDirectory()) {
      manifests.push(...findManifests(path));
    } else if (
      entry.isSymbolicLink() &&
      isPluginManifest(`${path}/plugin.json`)
    ) {
      throw new Error(`Expected a regular plugin directory at ${path}`);
    }
  }
  return manifests;
}

function versionFiles(): string[] {
  if (!lstatSync("plugins").isDirectory()) {
    throw new Error("Expected a regular directory at plugins");
  }
  const manifests = findManifests("plugins").sort();
  for (const path of requiredVersionFiles) {
    if (isPluginManifest(path) && !manifests.includes(path)) {
      throw new Error(`Missing required manifest ${path}`);
    }
  }
  return ["package.json", ...manifests];
}

type VersionLocation = { text: string; start: number; end: number };

// Reads the value after a top-level "version" key. Returns undefined when the
// string is not followed by a colon, so it is not a key.
function versionValue(
  source: string,
  keyEnd: number,
  found: VersionLocation | undefined,
): VersionLocation | undefined {
  const value = /^(\s*:\s*)("(?:[^"\\]|\\.)*")?/.exec(source.slice(keyEnd));
  if (!value) {
    return undefined;
  }
  if (found || !value[2]) {
    throw new Error("Expected exactly one top-level version string");
  }
  const start = keyEnd + value[1].length;
  return { text: JSON.parse(value[2]), start, end: start + value[2].length };
}

function locateVersion(source: string) {
  JSON.parse(source);
  let depth = 0;
  let version: VersionLocation | undefined;

  // Scan JSON strings and delimiters so nested properties and string contents
  // are skipped while the original formatting stays intact.
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    if (token[0] === "{" || token[0] === "[") {
      depth++;
    } else if (token[0] === "}" || token[0] === "]") {
      depth--;
    } else if (depth === 1 && JSON.parse(token[0]) === "version") {
      version =
        versionValue(source, token.index + token[0].length, version) ?? version;
    }
  }

  if (!version) {
    throw new Error("Expected exactly one top-level version string");
  }
  return version;
}

export function prepareVersionUpdate(
  path: string,
  source: string,
  target: string,
): { current: string; updated: string } {
  try {
    const { text: current, start, end } = locateVersion(source);
    const [major, minor, patch] = parseVersion(current);
    const [targetMajor, targetMinor, targetPatch] = parseVersion(target);
    const newer =
      major > targetMajor ||
      (major === targetMajor &&
        (minor > targetMinor ||
          (minor === targetMinor && patch > targetPatch)));
    if (newer) {
      throw new Error(`${current} is newer than expected version ${target}`);
    }
    const updated =
      current === target
        ? source
        : source.slice(0, start) + JSON.stringify(target) + source.slice(end);
    return { current, updated };
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`);
  }
}

function main(args: string[]) {
  const [mode, base] = args;
  if (args.length !== 2 || (mode !== "check" && mode !== "write")) {
    throw new Error(
      "Usage: bun scripts/version.ts <check|write> <base-version>",
    );
  }

  const target = patchVersion(base);
  const files = versionFiles().map((path) => {
    if (!lstatSync(path).isFile()) {
      throw new Error(`${path}: Expected a regular file`);
    }
    const source = readFileSync(path, "utf8");
    return { path, ...prepareVersionUpdate(path, source, target) };
  });
  const changed = files.filter(({ current }) => current !== target);

  if (mode === "check") {
    if (changed.length > 0) {
      throw new Error(
        changed
          .map(
            ({ path, current }) =>
              `${path}: expected ${target}, found ${current}`,
          )
          .join("\n"),
      );
    }
  } else {
    for (const { path, updated } of changed) {
      writeFileSync(path, updated);
    }
  }
  console.log(target);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
