import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, type Dirent } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { taubeHome } from "./home.ts";
import { packageBin } from "./path-adapter.ts";
import {
  binaryMember,
  distribution,
  isManifest,
  type Manifest,
  object,
  pinnedPackage,
} from "./registry.ts";

const run = promisify(execFile);

// Never extract an archive into the filesystem. Only stream the one regular
// member named by cmd to a fixed private file. Sibling paths and links cannot
// influence where bytes are written.
const extract = `
import sys, tarfile, zipfile, stat, shutil
src, member, dst, fmt = sys.argv[1:]
def copy(stream, size):
    if size <= 0 or size > 768 * 1024**2: raise ValueError("invalid executable size")
    with open(dst, "xb") as out: shutil.copyfileobj(stream, out, 1024*1024)
def matches(name): return name.removeprefix("./") == member
if fmt == "zip":
    with zipfile.ZipFile(src) as z:
        [m] = [m for m in z.infolist() if matches(m.filename)]
        if m.is_dir() or stat.S_IFMT(m.external_attr >> 16) not in (0, stat.S_IFREG): raise ValueError("expected regular file")
        with z.open(m) as f: copy(f, m.file_size)
else:
    with tarfile.open(src, "r|*") as t:
        for m in t:
            if matches(m.name):
                if not m.isreg(): raise ValueError("expected regular file")
                copy(t.extractfile(m), m.size)
`;

async function installBinary(entry: Manifest, dir: string) {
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
  if (
    value.sha256 !== undefined &&
    (typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(value.sha256))
  )
    throw new Error("Invalid archive SHA-256.");
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (
    !response.ok ||
    !response.body ||
    (url.protocol === "https:" && !response.url.startsWith("https:"))
  )
    throw new Error("Could not download binary archive.");
  const archive = join(dir, "download");
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    Readable.from(response.body),
    new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > 512 * 1024 ** 2)
          return done(new Error("Archive exceeds 512 MiB."));
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(archive, { flags: "wx", mode: 0o600 }),
  );
  if (value.sha256 && hash.digest("hex") !== value.sha256.toLowerCase())
    throw new Error("Archive SHA-256 mismatch.");
  const binDir = join(dir, "bin");
  await mkdir(binDir);
  if (process.platform === "win32" && !member.toLowerCase().endsWith(".exe"))
    throw new Error("Windows registry binaries must be native executables.");
  const command = join(
    binDir,
    process.platform === "win32" ? "adapter.exe" : basename(member),
  );
  if (/\.(zip|tar\.gz|tgz|tar\.bz2|tbz2)$/i.test(url.pathname)) {
    await run(
      "python3",
      [
        "-I",
        "-c",
        extract,
        archive,
        member,
        command,
        url.pathname.toLowerCase().endsWith(".zip") ? "zip" : "tar",
      ],
      { cwd: dir, timeout: 120000 },
    );
    await rm(archive);
  } else if (basename(url.pathname) === basename(member))
    await rename(archive, command);
  else
    throw new Error(
      "Unsupported archive format. Configure a local executable.",
    );
  await access(command);
  await chmod(command, 0o700);
  return command;
}

async function installPackage(entry: Manifest, dir: string) {
  const { name, spec } = pinnedPackage(entry, "npx");
  if (process.platform === "win32")
    throw new Error("Configure an installed npm adapter on Windows.");
  await writeFile(join(dir, "package.json"), '{"private":true}');
  await run(
    "npm",
    ["install", "--prefix", dir, "--no-audit", "--no-fund", "--", spec],
    { cwd: dir, timeout: 180000 },
  );
  const pkg = join(dir, "node_modules", name);
  const manifest = JSON.parse(
    await readFile(join(pkg, "package.json"), "utf8"),
  );
  if (manifest.name !== name || manifest.version !== entry.version)
    throw new Error(
      "Installed package identity differs from the registry pin.",
    );
  const bin = packageBin(name, manifest.bin);
  if (!bin) throw new Error("No unambiguous npm package executable.");
  const command = await realpath(resolve(pkg, bin.file));
  const path = relative(pkg, command);
  if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`))
    throw new Error("Executable outside the installed package.");
  await access(command, 1);
  return command;
}

function receiptPath(id: string) {
  return join(taubeHome(), "adapters", id, "active.json");
}
export async function registrations() {
  let directories: Dirent[];
  try {
    directories = await readdir(join(taubeHome(), "adapters"), {
      withFileTypes: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records = await Promise.all(
    directories
      .filter(
        (entry) => entry.isDirectory() && /^[a-z][a-z0-9-]*$/.test(entry.name),
      )
      .map((entry) => registrationForListing(entry.name)),
  );
  return records.filter((record) => record !== undefined);
}
type Installation = {
  command: string;
  args: string[];
  env: Record<string, string>;
  version: string;
  binDirectory?: string;
};
export type Registration = {
  id: string;
  manifest?: Manifest;
  installation?: Installation;
  configError?: string;
};

function isInstallation(value: unknown): value is Installation {
  if (!object(value)) return false;
  const { command, args, env, version, binDirectory } = value;
  return (
    typeof command === "string" &&
    isAbsolute(command) &&
    !command.includes("\0") &&
    Array.isArray(args) &&
    args.every((arg) => typeof arg === "string" && !arg.includes("\0")) &&
    object(env) &&
    Object.entries(env).every(
      ([key, val]) =>
        key &&
        !/[=\0]/.test(key) &&
        typeof val === "string" &&
        !val.includes("\0"),
    ) &&
    typeof version === "string" &&
    (binDirectory === undefined ||
      (typeof binDirectory === "string" && !binDirectory.includes("\0")))
  );
}

export async function registrationForListing(
  id: string,
): Promise<Registration | undefined> {
  let source: string;
  try {
    source = await readFile(receiptPath(id), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return {
      id,
      configError: `Could not read adapter registration for ${id}.`,
    };
  }
  const invalid = {
    id,
    configError: `Invalid adapter registration for ${id}.`,
  };
  let record: unknown;
  try {
    record = JSON.parse(source);
  } catch {
    return invalid;
  }
  if (object(record)) {
    if (isManifest(record.manifest) && record.manifest.id === id) {
      if (
        record.installation !== undefined &&
        !isInstallation(record.installation)
      )
        return { ...invalid, manifest: record.manifest };
      return {
        id,
        manifest: record.manifest,
        installation: record.installation,
      };
    }
    // Early private installs saved just their resolved launcher.
    if (!record.manifest && isInstallation(record))
      return { id, installation: record };
  }
  return invalid;
}

export async function registration(id: string) {
  const record = await registrationForListing(id);
  if (record?.configError) throw new Error(record.configError);
  return record;
}
async function saveRegistration(record: {
  manifest: Manifest;
  installation?: Installation;
}) {
  const root = join(taubeHome(), "adapters", record.manifest.id);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const tmp = join(root, randomUUID());
  try {
    await writeFile(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    await rename(tmp, receiptPath(record.manifest.id));
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function addAdapter(manifest: Manifest) {
  const current = await registrationForListing(manifest.id);
  if (current?.configError || !isDeepStrictEqual(current?.manifest, manifest)) {
    const sameLauncher =
      current?.manifest?.version === manifest.version &&
      isDeepStrictEqual(current.manifest.distribution, manifest.distribution);
    await saveRegistration({
      manifest,
      installation: sameLauncher ? current.installation : undefined,
    });
  }
  return { id: manifest.id, version: manifest.version };
}
export async function install(entry: Manifest, kind: string) {
  if (kind === "uvx") {
    const { name } = pinnedPackage(entry, kind);
    throw new Error(
      `Install ${name} manually with uv tool install ${name}==${entry.version}, then configure its literal argv.`,
    );
  }
  if (kind !== "binary" && kind !== "npx")
    throw new Error("Unknown distribution type.");
  const { args, env } = distribution(entry, kind);
  const root = join(taubeHome(), "adapters", entry.id);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, `${entry.version}-`));
  try {
    const command =
      kind === "binary"
        ? await installBinary(entry, dir)
        : await installPackage(entry, dir);
    const receipt = {
      command,
      args,
      env,
      version: entry.version,
      ...(kind === "npx" && {
        binDirectory: join(dir, "node_modules", ".bin"),
      }),
    };
    await saveRegistration({ manifest: entry, installation: receipt });
    return { id: entry.id, version: entry.version, distribution: kind };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
