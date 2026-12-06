import { fork } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { taubeChildEnv, taubeHome } from "./home.ts";
import {
  installationTree,
  registration,
  registrations,
  saveRegistration,
  stageDistribution,
  withAdapterStateLock,
} from "./install.ts";
import { newerVersion, object, writeCacheFile } from "./registry.ts";
import { registryIndex, targetIdPattern } from "./registry-overlay.ts";
import { listSessions } from "./sessions.ts";

type Check = { lastUpdateCheckAt?: string; latestVersion?: string };
const day = 86_400_000;

function root(id: string) {
  return join(taubeHome(), "adapters", id);
}

export async function lastCheck(id: string): Promise<Check> {
  try {
    const value: unknown = JSON.parse(
      await readFile(join(root(id), "update.json"), "utf8"),
    );
    if (!object(value)) return {};
    return {
      ...(typeof value.latestVersion === "string" && {
        latestVersion: value.latestVersion,
      }),
      ...(typeof value.lastUpdateCheckAt === "string" && {
        lastUpdateCheckAt: value.lastUpdateCheckAt,
      }),
    };
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return {};
    throw error;
  }
}

async function clean(id: string, command: string) {
  const active = installationTree(id, command);
  const candidates = (await readdir(root(id), { withFileTypes: true })).filter(
    (entry) =>
      entry.isDirectory() &&
      entry.name !== active &&
      installationTree(id, join(root(id), entry.name, "bin")),
  );
  if (!candidates.length) return;
  const keep = new Set<string | undefined>();
  for (const session of await listSessions()) {
    if (
      session.launcher &&
      (session.acpSessionId || session.status === "running")
    )
      keep.add(installationTree(id, session.launcher.command));
  }
  for (const entry of candidates) {
    if (!keep.has(entry.name))
      await rm(join(root(id), entry.name), { recursive: true, force: true });
  }
}

function recent(state: Check) {
  return Date.now() - Date.parse(state.lastUpdateCheckAt ?? "") < day;
}

export async function checkAdapter(id: string, daily = false, npx = false) {
  if (!targetIdPattern.test(id)) throw new Error("Invalid registry ID.");
  return withAdapterStateLock(`.update-${id}`, async () => {
    const state = await lastCheck(id);
    if (daily && recent(state)) return;
    const local = await registryIndex();
    if (local.userEntries.has(id)) return;
    const initial = (await registration(id))?.installation;
    if (
      !initial &&
      !npx &&
      !state.lastUpdateCheckAt &&
      !(process.platform === "win32" && local.agents.get(id)?.distribution.npx)
    )
      throw new Error(`No installed adapter for ${id}.`);
    const path = join(root(id), "update.json");
    state.lastUpdateCheckAt = new Date().toISOString();
    await writeCacheFile(path, JSON.stringify(state));
    const index = await registryIndex({ forDispatch: false, forUpdate: true });
    if (index.warning || index.errors.has(id))
      throw new Error(index.warning ?? index.errors.get(id));
    if (index.userEntries.has(id)) return;
    const entry = index.agents.get(id);
    if (!entry) throw new Error(`Missing registry entry for ${id}.`);
    state.latestVersion = entry.version;
    await writeCacheFile(path, JSON.stringify(state));
    if (npx || !initial || !installationTree(id, initial.command)) return;
    const newer = newerVersion(entry.version, initial.version);
    const staged = newer
      ? await stageDistribution(
          entry,
          initial.binDirectory ? "npx" : "binary",
          true,
        )
      : undefined;
    let activated = false;
    try {
      await withAdapterStateLock(id, async () => {
        const current = (await registration(id))?.installation;
        const effective = await registryIndex();
        if (
          current?.command !== initial.command ||
          effective.userEntries.has(id) ||
          effective.errors.has(id) ||
          effective.warning
        )
          return;
        if (staged) {
          const { "x-taube": _fields, ...manifest } = entry;
          await saveRegistration({
            manifest,
            installation: { ...staged.receipt, managed: initial.managed },
          });
          activated = true;
        }
        await clean(id, staged?.receipt.command ?? current.command);
      });
    } finally {
      if (staged && !activated)
        await rm(staged.dir, { recursive: true, force: true });
    }
  });
}

export async function updateInstalled(requested?: string) {
  const index = await registryIndex();
  if (requested && !targetIdPattern.test(requested))
    throw new Error("Invalid registry ID.");
  const ids = requested
    ? [index.aliases.get(requested) ?? requested]
    : (await registrations())
        .filter((record) => record.installation || record.checkedOnly)
        .map((record) => record.id);
  let status = 0;
  for (const id of ids) {
    try {
      await checkAdapter(id);
    } catch (error) {
      console.error(`taube: update ${id}: ${(error as Error).message}`);
      status = 1;
    }
  }
  return status;
}

export async function startUpdate(id: string, npx: boolean) {
  // A slow registry must not keep either dispatch or its caller's pipes open.
  if (recent(await lastCheck(id))) return;
  const worker = fork(
    process.argv[1],
    ["_adapter-update", id, ...(npx ? ["npx"] : [])],
    {
      detached: true,
      stdio: [
        "ignore",
        "ignore",
        process.stderr.isTTY ? "inherit" : "ignore",
        "ipc",
      ],
      env: taubeChildEnv(),
    },
  );
  worker.on("message", (message) => console.error(message));
  worker.on("error", (error) =>
    console.error(`taube: update ${id}: ${error.message}`),
  );
  worker.channel?.unref();
  worker.unref();
}
