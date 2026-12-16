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
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { executableOnPath } from "./adapter.ts";
import { taubeHome } from "./home.ts";
import { packageBin } from "./path-adapter.ts";
import {
  binaryMember,
  distribution,
  isManifest,
  type Manifest,
  pinnedPackage,
  writeCacheFile,
} from "./registry.ts";
import { type RegistryEntry, registryIndex } from "./registry-overlay.ts";
import { isRecord } from "./shared/record.ts";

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
  return unpackBinary(dir, member, url, archive);
}

async function unpackBinary(
  dir: string,
  member: string,
  url: URL,
  archive: string,
) {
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

// Ask npm for the configured registry's integrity and install the exact bytes
// that matched it. Package scripts only run after verification.
async function verifiedTarball(entry: Manifest, dir: string, npm: string) {
  const { spec } = pinnedPackage(entry, "npx");
  const opts = { cwd: dir, timeout: 180000 };
  const { stdout } = await run(
    npm,
    ["view", spec, "dist.integrity", "--json"],
    opts,
  );
  const integrity: unknown = JSON.parse(stdout || "null");
  const match =
    typeof integrity === "string" &&
    /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+=*)$/.exec(integrity);
  if (!match) throw new Error("Missing npm registry integrity.");
  const packed = await run(
    npm,
    ["pack", "--ignore-scripts", "--json", "--", spec],
    opts,
  );
  const filename = JSON.parse(packed.stdout)[0]?.filename;
  if (
    typeof filename !== "string" ||
    basename(filename) !== filename ||
    !filename.endsWith(".tgz")
  )
    throw new Error("Invalid npm pack result.");
  const tarball = join(dir, filename);
  if (
    createHash(match[1])
      .update(await readFile(tarball))
      .digest("base64") !== match[2]
  )
    throw new Error("npm registry integrity mismatch.");
  return tarball;
}

async function installPackage(
  entry: Manifest,
  dir: string,
  {
    signal,
    npm = "npm",
    verify = false,
  }: { signal?: AbortSignal; npm?: string; verify?: boolean } = {},
) {
  const { name, spec } = pinnedPackage(entry, "npx");
  if (process.platform === "win32")
    throw new Error("Configure an installed npm adapter on Windows.");
  await writeFile(join(dir, "package.json"), '{"private":true}');
  const tarball = verify ? await verifiedTarball(entry, dir, npm) : undefined;
  await run(
    npm,
    [
      "install",
      "--prefix",
      dir,
      "--no-audit",
      "--no-fund",
      "--",
      tarball ?? spec,
    ],
    { cwd: dir, timeout: 180000, signal },
  );
  if (tarball) await rm(tarball);
  return installedPackageBin(name, entry.version, dir);
}

async function installedPackageBin(name: string, version: string, dir: string) {
  const pkg = join(await realpath(dir), "node_modules", name);
  const manifest = JSON.parse(
    await readFile(join(pkg, "package.json"), "utf8"),
  );
  if (manifest.name !== name || manifest.version !== version)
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

export function installationTree(id: string, command: string) {
  const [name, file] = relative(
    join(taubeHome(), "adapters", id),
    command,
  ).split(sep);
  return file && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]{6})?$/.test(name)
    ? name
    : undefined;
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
      .map(async ({ name: id }): Promise<Registration | undefined> => {
        const record = await registrationForListing(id);
        if (record) return record;
        // A runner such as npx has check metadata but no install receipt.
        const checked = await access(
          join(taubeHome(), "adapters", id, "update.json"),
        ).then(
          () => true,
          () => false,
        );
        if (checked) return { id, checkedOnly: true } satisfies Registration;
      }),
  );
  return records.filter((record) => record !== undefined);
}

type Installation = {
  command: string;
  args: string[];
  env: Record<string, string>;
  version: string;
  binDirectory?: string;
  managed?: true;
};
export type Registration = {
  checkedOnly?: true;
  id: string;
  manifest?: Manifest;
  installation?: Installation;
  configError?: string;
};

function isInstallation(value: unknown): value is Installation {
  if (!isRecord(value)) return false;
  const { command, args, env, version, binDirectory, managed } = value;
  return (
    typeof command === "string" &&
    isAbsolute(command) &&
    !command.includes("\0") &&
    Array.isArray(args) &&
    args.every((arg) => typeof arg === "string" && !arg.includes("\0")) &&
    isRecord(env) &&
    Object.entries(env).every(
      ([key, val]) =>
        key &&
        !/[=\0]/.test(key) &&
        typeof val === "string" &&
        !val.includes("\0"),
    ) &&
    typeof version === "string" &&
    (managed === undefined || managed === true) &&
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
  if (isRecord(record)) {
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

// The v0.2.0 reader accepts a bare installation object.
export async function removeReceiptManifest(record: Registration) {
  if (!record.manifest) return;
  if (record.configError) throw new Error(record.configError);
  const path = receiptPath(record.id);
  if (record.installation)
    await writeCacheFile(path, JSON.stringify(record.installation));
  else await rm(path, { force: true });
}

export async function saveRegistration(record: {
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

export async function withAdapterStateLock<T>(
  id: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
) {
  const directory = join(taubeHome(), "adapter-locks");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Keep the lock file in place. SQLite releases the OS lock on process death.
  const { DatabaseSync } = await import("node:sqlite");
  const lock = new DatabaseSync(join(directory, id));
  try {
    const deadline = Date.now() + 360_000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        if (Date.now() >= deadline)
          throw new Error(`Timed out waiting for the ${id} lock.`);
        await delay(100, undefined, { signal });
      }
    }
    return await operation();
  } finally {
    lock.close();
  }
}

// Keep disposable trees separate from explicit installs, which also have
// version-suffixed names and may still be referenced by session records.
async function ensureManagedPackage(
  entry: Manifest,
  signal?: AbortSignal,
  expected?: string,
  directory = entry.version,
) {
  const { name, spec } = pinnedPackage(entry, "npx");
  const root = join(taubeHome(), "adapters", entry.id);
  const dir = join(root, directory);
  const existing = await installedPackageBin(name, entry.version, dir).catch(
    () => undefined,
  );
  if (existing && (!expected || existing === expected)) return existing;
  const npm = executableOnPath("npm", true);
  if (!npm) throw new Error("npm is required on PATH.");
  const stagingRoot = join(root, ".staging");
  await rm(stagingRoot, { recursive: true, force: true });
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(stagingRoot, `${entry.version}-`));
  console.error(`taube: installing ${spec}`);
  try {
    const bin = await installPackage(entry, staging, {
      signal,
      npm,
      verify: directory !== entry.version,
    });
    signal?.throwIfAborted();
    const command = join(dir, relative(await realpath(staging), bin));
    if (expected && command !== expected)
      throw new Error(
        "The installed package bin differs from the recorded path.",
      );
    if (expected) await rm(dir, { recursive: true, force: true });
    await rename(staging, dir);
    return command;
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

function installDetail(cause: unknown) {
  const stderr = (cause as { stderr?: unknown } | null)?.stderr;
  const diagnostic =
    typeof stderr === "string"
      ? stderr
          .split(/\r?\n/)
          .find((line) => /^npm (?:error|ERR!)(?: |$)/i.test(line))
      : undefined;
  const message =
    cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
  return [message, diagnostic].filter(Boolean).join(" ");
}

export function managedPackage(
  id: string,
  command: string,
  version: string | null,
) {
  if (
    !/^[a-z][a-z0-9-]*$/.test(id) ||
    !version ||
    !/^\d+\.\d+\.\d+$/.test(version)
  )
    throw new Error("Invalid managed adapter identity.");
  const directory = installationTree(id, command);
  if (!directory || directory.split("-")[0] !== version)
    throw new Error("The command is outside the managed package directory.");
  const modules = join(taubeHome(), "adapters", id, directory, "node_modules");
  const parts = relative(modules, command).split(sep);
  const name = parts.splice(0, parts[0]?.startsWith("@") ? 2 : 1).join("/");
  if (parts.length === 0 || !command.startsWith(modules + sep))
    throw new Error("The command is outside the managed package directory.");
  const manifest = {
    id,
    version,
    name,
    description: "",
    distribution: { npx: { package: `${name}@${version}` } },
  };
  pinnedPackage(manifest, "npx");
  return { manifest, directory };
}

export async function repairManagedNpm(
  id: string,
  command: string,
  version: string | null,
  signal?: AbortSignal,
  lock = withAdapterStateLock,
) {
  try {
    const { manifest, directory } = managedPackage(id, command, version);
    await lock(
      id,
      async () => {
        if (!executableOnPath(command, true))
          await ensureManagedPackage(manifest, signal, command, directory);
      },
      signal,
    );
  } catch (cause) {
    signal?.throwIfAborted();
    throw new Error(
      `Could not restore managed adapter at ${command}. Run taube install ${id} npx to install the current version. ${installDetail(cause)}`,
      { cause },
    );
  }
}

export async function materializeNpm(
  entry: RegistryEntry,
  signal?: AbortSignal,
  lock = withAdapterStateLock,
) {
  const { spec } = pinnedPackage(entry, "npx");
  let installing = spec;
  try {
    return await lock(
      entry.id,
      async () => {
        const current = await registration(entry.id);
        if (current?.installation) return current.installation;
        // An explicit registration may have changed while we waited.
        const index = await registryIndex();
        const effective = current?.manifest
          ? index.registered(current.manifest)
          : (index.agents.get(entry.id) ?? entry);
        const { "x-taube": _metadata, ...manifest } = effective;
        const pkg = pinnedPackage(manifest, "npx");
        installing = pkg.spec;
        const { args, env } = distribution(manifest, "npx");
        const root = join(taubeHome(), "adapters", entry.id);
        const dir = join(root, manifest.version);
        const command = await ensureManagedPackage(manifest, signal);
        const receipt: Installation = {
          command,
          args,
          env,
          version: manifest.version,
          binDirectory: join(dir, "node_modules", ".bin"),
          managed: true,
        };
        await saveRegistration({ manifest, installation: receipt });
        return receipt;
      },
      signal,
    );
  } catch (cause) {
    signal?.throwIfAborted();
    const detail = installDetail(cause);
    throw new Error(
      `Could not install ${installing}. Run taube install ${entry.id} npx with npm on PATH, install it manually with npm install -g ${installing} and put its bin on PATH, or configure literal argv. ${detail}`,
      { cause },
    );
  }
}

export function install(entry: Manifest, kind: string) {
  return withAdapterStateLock(entry.id, async () => {
    const { receipt, dir } = await stageDistribution(entry, kind);
    try {
      await saveRegistration({ manifest: entry, installation: receipt });
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return { id: entry.id, version: entry.version, distribution: kind };
  });
}

export async function stageDistribution(
  entry: Manifest,
  kind: string,
  verify = false,
) {
  if (kind === "uvx") {
    const { name } = pinnedPackage(entry, kind);
    throw new Error(
      `Install ${name} manually with uv tool install ${name}==${entry.version}, then configure its literal argv.`,
    );
  }
  if (kind !== "binary" && kind !== "npx")
    throw new Error("Unknown distribution type.");
  const { args, env, value } = distribution(entry, kind);
  if (verify && kind === "binary" && !value.sha256)
    throw new Error("Missing archive SHA-256.");
  const root = join(taubeHome(), "adapters", entry.id);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, `${entry.version}-`));
  try {
    const command =
      kind === "binary"
        ? await installBinary(entry, dir)
        : await installPackage(entry, dir, { verify });
    const receipt = {
      command,
      args,
      env,
      version: entry.version,
      ...(kind === "npx" && {
        binDirectory: join(dir, "node_modules", ".bin"),
      }),
    };
    return { receipt, dir };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
