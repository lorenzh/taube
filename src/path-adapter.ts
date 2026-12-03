import { readdir, readFile, realpath } from "node:fs/promises";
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
import {
  binaryMember,
  distribution,
  type Manifest,
  object,
  registryPackage,
} from "./registry.ts";

export type PathAdapter = {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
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
  if (!object(bins)) return;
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

async function npmLauncher(entry: Manifest, lookup: LookupExecutable) {
  const { name } = registryPackage(entry, "npx");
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
  // Also recognize symlinked package managers and manual bin links.
  for (const candidate of new Set([entry.id, basename(name)])) {
    const file = lookup(candidate);
    if (!file) continue;
    const dest = await realpath(file);
    for (let dir = dirname(dest); dirname(dir) !== dir; dir = dirname(dir))
      if (basename(dir) === basename(name)) roots.add(dir);
  }
  for (const root of roots) {
    try {
      const pkg = JSON.parse(
        await readFile(join(root, "package.json"), "utf8"),
      );
      if (pkg.name !== name || typeof pkg.version !== "string") continue;
      const bin = packageBin(name, pkg.bin);
      if (!bin) continue;
      const command = lookup(bin.name);
      if (!command || /\.(bat|cmd)$/i.test(command)) continue;
      const declared = await realpath(resolve(root, bin.file));
      const inside = relative(await realpath(root), declared);
      if (
        isAbsolute(inside) ||
        inside === ".." ||
        inside.startsWith(`..${sep}`) ||
        declared !== (await realpath(command))
      )
        continue;
      const { args, env } = distribution(entry, "npx");
      return {
        name: bin.name,
        command,
        args,
        env,
        installedVersion: pkg.version,
      };
    } catch {
      /* Missing or incomplete installation. */
    }
  }
}

async function uvLauncher(entry: Manifest, lookup: LookupExecutable) {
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
  const normalize = (text: string) =>
    text.replace(/[-_.]+/g, "-").toLowerCase();
  for (const site of sites) {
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
      const { args, env } = distribution(entry, "uvx");
      return { name, command, args, env, installedVersion: version };
    }
  }
}

export async function detectPathAdapter(
  entry: Manifest,
  lookup = lookupOnPath,
): Promise<PathAdapter | undefined> {
  if (entry.distribution.binary) {
    try {
      const { value, args, env } = distribution(entry, "binary");
      const name = basename(binaryMember(value.cmd));
      const stem = name.replace(/\.exe$/i, "");
      // A general CLI needs an ACP invocation. A bundled helper called e.g.
      // "cli" gives too little evidence to identify a system PATH executable.
      const dedicated = stem !== "acp" && /(^|[-_])acp($|[-_])/i.test(stem);
      const named =
        stem === entry.id ||
        entry.id.startsWith(`${stem}-`) ||
        stem.toLowerCase() === entry.name.toLowerCase();
      // Bundled interpreters and package runners do not identify their payload
      // when found on the system PATH.
      const runtime =
        /^(?:node|bunx?|deno|npm|npx|uvx?|python(?:[0-9.]+)?|sh|bash|env|cmd|pwsh|powershell)$/i.test(
          stem,
        );
      const usesArchivePath = args.some((arg) =>
        /(?:^|=)\.{1,2}[/\\]/.test(arg),
      );
      if (
        safeName(name) &&
        !runtime &&
        !usesArchivePath &&
        (dedicated || (named && args.some((arg) => arg.trim().length > 0)))
      ) {
        const command = lookup(name);
        if (command && !/\.(bat|cmd)$/i.test(command))
          return { name, command, args, env };
      }
    } catch {
      /* Another distribution may be usable on this host. */
    }
  }
  for (const kind of ["npx", "uvx"] as const) {
    if (!entry.distribution[kind]) continue;
    try {
      const found =
        kind === "npx"
          ? await npmLauncher(entry, lookup)
          : await uvLauncher(entry, lookup);
      if (found) return found;
    } catch {
      /* Incomplete metadata cannot identify a PATH adapter. */
    }
  }
}
