import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { executableOnPath } from "./adapter.ts";
import { latestNpmBins } from "./npm-bins.ts";
import { binaryMember, distribution, registryPackage } from "./registry.ts";
import type { RegistryEntry } from "./registry-overlay.ts";
import { isRecord } from "./shared/record.ts";

export type PathAdapter = {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  verified: boolean;
  onPath: boolean;
  installedVersion?: string;
};

type LookupExecutable = (name: string) => string | undefined;
const lookupOnPath: LookupExecutable = (name) => executableOnPath(name, true);

// Skip repeated filesystem probes for names absent from every PATH directory.
export async function indexPathExecutables(): Promise<LookupExecutable> {
  if (process.platform === "win32") return lookupOnPath;
  const directories = new Set(
    (process.env.PATH ?? "").split(delimiter).filter(isAbsolute),
  );
  try {
    const entries = await Promise.all(
      [...directories].map(async (directory) => {
        try {
          return await readdir(directory);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return [];
          throw error;
        }
      }),
    );
    const names = new Set(entries.flat().map((name) => name.toLowerCase()));
    return (name) =>
      names.has(name.toLowerCase()) ? lookupOnPath(name) : undefined;
  } catch {
    // An executable can be reachable even when its directory cannot be listed.
    return lookupOnPath;
  }
}

function safeName(name: string) {
  return /^[a-z0-9][a-z0-9._+-]*$/i.test(name) && !/\.(bat|cmd)$/i.test(name);
}

// Match npm exec's unambiguous default bin. Keep the published command name
// as well as its path so a different executable on PATH cannot stand in for it.
export function packageBin(name: string, bins: unknown) {
  if (typeof bins === "string" && bins.trim() && safeName(basename(name)))
    return { name: basename(name), file: bins };
  if (!isRecord(bins)) return;
  const entries = Object.entries(bins);
  const preferred = entries.find(([bin]) => bin === basename(name));
  const choice =
    preferred ??
    (new Set(Object.values(bins)).size === 1 ? entries[0] : undefined);
  if (
    choice &&
    safeName(choice[0]) &&
    typeof choice[1] === "string" &&
    choice[1].trim()
  )
    return { name: choice[0], file: choice[1] };
}

export function registryBinNames(
  entry: RegistryEntry,
  bins: Record<string, unknown>,
) {
  const names: string[] = [];
  for (const kind of ["binary", "npx", "uvx"] as const) {
    try {
      if (kind === "binary") {
        names.push(basename(binaryMember(distribution(entry, kind).value.cmd)));
      } else {
        const { name, version } = registryPackage(entry, kind);
        names.push(
          (kind === "npx" &&
            packageBin(
              name,
              bins[`${name}@${version}`] ?? latestNpmBins(name, bins),
            )?.name) ||
            basename(name),
        );
      }
    } catch {
      // The distribution is absent or unusable on this host.
    }
  }
  return names;
}

function npmPathRoots(name: string) {
  const roots = new Set<string>();
  for (const dir of (process.env.PATH ?? "")
    .split(delimiter)
    .filter(isAbsolute)) {
    if (basename(dir) === ".bin" && basename(dirname(dir)) === "node_modules")
      roots.add(join(dirname(dir), name));
    if (basename(dir) === "bin")
      roots.add(join(dirname(dir), "lib", "node_modules", name));
    if (process.platform === "win32")
      roots.add(join(dir, "node_modules", name));
  }
  return roots;
}

async function addLinkedRoots(
  roots: Set<string>,
  name: string,
  candidates: Set<string>,
  lookup: LookupExecutable,
) {
  // Also recognize symlinked package managers and manual bin links.
  for (const candidate of candidates) {
    const file = lookup(candidate);
    if (!file) continue;
    const dest = await realpath(file).catch(() => undefined);
    if (!dest) continue;
    for (let dir = dirname(dest); dirname(dir) !== dir; dir = dirname(dir))
      if (basename(dir) === basename(name)) roots.add(dir);
  }
}

async function npmLauncher(
  entry: RegistryEntry,
  lookup: LookupExecutable,
  publishedBin?: string,
) {
  const { name } = registryPackage(entry, "npx");
  const roots = npmPathRoots(name);
  await addLinkedRoots(
    roots,
    name,
    new Set([publishedBin ?? basename(name), entry.id]),
    lookup,
  );
  for (const root of roots) {
    try {
      const adapter = await installedNpmLauncher(
        root,
        entry,
        name,
        lookup,
        publishedBin,
      );
      if (adapter) return adapter;
    } catch {
      /* Missing or incomplete installation. */
    }
  }
}

async function installedNpmLauncher(
  root: string,
  entry: RegistryEntry,
  name: string,
  lookup: LookupExecutable,
  publishedBin?: string,
): Promise<PathAdapter | undefined> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (pkg.name !== name || typeof pkg.version !== "string") return;
  const bin = packageBin(name, pkg.bin);
  if (!bin || (publishedBin && bin.name !== publishedBin)) return;
  const command = lookup(bin.name);
  if (!command || /\.(bat|cmd)$/i.test(command)) return;
  const declared = await realpath(resolve(root, bin.file));
  const inside = relative(await realpath(root), declared);
  if (
    isAbsolute(inside) ||
    inside === ".." ||
    inside.startsWith(`..${sep}`) ||
    declared !== (await realpath(command))
  )
    return;
  const { args, env } = distribution(entry, "npx");
  return {
    name: bin.name,
    command,
    args,
    env,
    verified: true,
    onPath: true,
    installedVersion: pkg.version,
  };
}

async function uvLauncher(entry: RegistryEntry, lookup: LookupExecutable) {
  const { name } = registryPackage(entry, "uvx");
  // uvx runs the package's same-named console script by default. Confirm
  // ownership via the installed wheel's RECORD inside that virtualenv.
  const command = lookup(name);
  if (!command || /\.(bat|cmd)$/i.test(command)) return;
  const script = await realpath(command);
  if (basename(script).replace(/\.exe$/i, "") !== name) return;
  const bin = dirname(script);
  if (!["bin", "scripts"].includes(basename(bin).toLowerCase())) return;
  const root = dirname(bin);
  await readFile(join(root, "pyvenv.cfg"), "utf8");
  const lib = join(root, process.platform === "win32" ? "Lib" : "lib");
  const sites =
    process.platform === "win32"
      ? [join(lib, "site-packages")]
      : (await readdir(lib))
          .filter((n) => /^python\d+\.\d+$/.test(n))
          .map((n) => join(lib, n, "site-packages"));
  for (const site of sites) {
    const version = await wheelVersion(site, name, script);
    if (!version) continue;
    const { args, env } = distribution(entry, "uvx");
    return {
      name,
      command,
      args,
      env,
      verified: true,
      onPath: true,
      installedVersion: version,
    };
  }
}

async function wheelVersion(site: string, name: string, script: string) {
  const normalize = (text: string) =>
    text.replace(/[-_.]+/g, "-").toLowerCase();
  for (const dir of await readdir(site)) {
    if (
      !dir.endsWith(".dist-info") ||
      !normalize(dir).startsWith(`${normalize(name)}-`)
    )
      continue;
    const metadata = await readFile(join(site, dir, "METADATA"), "utf8");
    const pkg = /^Name: ([^\r\n]+)/m.exec(metadata)?.[1];
    const version = /^Version: ([^\r\n]+)/m.exec(metadata)?.[1];
    if (!pkg || normalize(pkg) !== normalize(name) || !version) continue;
    const record = await readFile(join(site, dir, "RECORD"), "utf8");
    if (
      !record
        .split(/\r?\n/)
        .some((line) => resolve(site, line.split(",")[0]) === script)
    )
      continue;
    return version;
  }
}

function binaryLauncher(entry: RegistryEntry) {
  const { value, args, env } = distribution(entry, "binary");
  const name = basename(binaryMember(value.cmd));
  const stem = name.replace(/\.exe$/i, "");
  // A general CLI needs an ACP invocation and a recognizable command name.
  const dedicated = stem !== "acp" && /(^|[-_])acp($|[-_])/i.test(stem);
  const named =
    stem === entry.id ||
    entry.id.startsWith(`${stem}-`) ||
    stem.startsWith(`${entry.id}-`) ||
    stem.toLowerCase() === entry.name.toLowerCase();
  // Interpreters and archive-relative arguments require the original archive.
  const runtime =
    /^(?:node|bunx?|deno|npm|npx|uvx?|python(?:[0-9.]+)?|sh|bash|env|cmd|pwsh|powershell)$/i.test(
      stem,
    );
  const usesArchivePath = args.some((arg) => /(?:^|=)\.{1,2}[/\\]/.test(arg));
  if (safeName(name) && !runtime && !usesArchivePath) {
    const hasArgs = args.some((arg) => arg.trim().length > 0);
    if (dedicated || hasArgs)
      return { name, args, env, auto: dedicated || named };
  }
}

function nativeCommand(command: string | undefined) {
  return command && !/\.(bat|cmd)$/i.test(command) ? command : undefined;
}

export function detectRequiredCommand(
  commands: string[],
  lookup = lookupOnPath,
) {
  return commands.find((command) => nativeCommand(lookup(command)));
}

function userCommands(home: string, name: string) {
  const bin = name.replace(/\.exe$/i, "");
  const executable = process.platform === "win32" ? `${bin}.exe` : name;
  return [
    join(home, `.${bin}`, "bin", executable),
    join(home, ".local", "bin", executable),
  ];
}

export async function detectPathAdapters(
  entry: RegistryEntry,
  bins: Record<string, unknown>,
  lookup = lookupOnPath,
): Promise<PathAdapter[]> {
  const onPath: PathAdapter[] = [];
  const offPath: PathAdapter[] = [];
  const home =
    (process.platform === "win32"
      ? process.env.USERPROFILE
      : process.env.HOME) || homedir();
  type LaunchFields = Pick<PathAdapter, "args" | "env">;
  let overlayLaunch: LaunchFields | undefined;
  function findOffPath(path: string, launch: LaunchFields) {
    const file = /^~[/\\]/.test(path) ? resolve(home, path.slice(2)) : path;
    if (!isAbsolute(file)) return;
    const command = nativeCommand(executableOnPath(file, true));
    if (command)
      offPath.push({
        ...launch,
        name: basename(command),
        command,
        verified: false,
        onPath: false,
      });
  }
  function findInHome(launch: LaunchFields, name?: string) {
    overlayLaunch ??= launch;
    if (name) {
      for (const path of userCommands(home, name)) findOffPath(path, launch);
    }
  }

  const detectors = { binary: detectBinary, npx: detectNpm, uvx: detectUv };
  for (const kind of ["binary", "npx", "uvx"] as const) {
    if (!entry.distribution[kind]) continue;
    try {
      await detectors[kind]();
    } catch {
      /* Another distribution may be usable on this host. */
    }
  }
  if (overlayLaunch) {
    for (const path of entry["x-taube"]?.paths ?? [])
      findOffPath(path, overlayLaunch);
  }
  return [...onPath, ...offPath];
  function detectBinary() {
    const launch = binaryLauncher(entry);
    if (!launch) return;
    const { name, args, env, auto } = launch;
    const command = auto ? nativeCommand(lookup(name)) : undefined;
    if (command)
      onPath.push({
        name,
        args,
        env,
        command,
        verified: true,
        onPath: true,
      });
    findInHome({ args, env }, auto ? name : undefined);
  }
  async function detectNpm() {
    const { name, version } = registryPackage(entry, "npx");
    const exact = version ? bins[`${name}@${version}`] : undefined;
    const publishedBin = packageBin(name, exact)?.name;
    const owned =
      exact === undefined || publishedBin
        ? await npmLauncher(entry, lookup, publishedBin)
        : undefined;
    const bin =
      publishedBin ??
      (exact === undefined
        ? packageBin(name, latestNpmBins(name, bins))?.name
        : undefined);
    if (owned) onPath.push(owned);
    const launch = distribution(entry, "npx");
    if (bin && bin !== owned?.name) await detectUnownedBin(bin, launch);
    findInHome({ args: launch.args, env: launch.env }, bin ?? owned?.name);
  }
  async function detectUnownedBin(bin: string, launch: LaunchFields) {
    const command = nativeCommand(lookup(bin));
    const dest = command && (await realpath(command).catch(() => undefined));
    // An executable belonging to another npm package cannot stand in for this one.
    if (command && dest && !dest.split(sep).includes("node_modules"))
      onPath.push({
        name: bin,
        args: launch.args,
        env: launch.env,
        command,
        verified: false,
        onPath: true,
      });
  }
  async function detectUv() {
    const { name } = registryPackage(entry, "uvx");
    const { args, env } = distribution(entry, "uvx");
    const owned = await uvLauncher(entry, lookup).catch(() => undefined);
    if (owned) onPath.push(owned);
    findInHome({ args, env }, name);
  }
}
