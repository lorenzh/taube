import { fork } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { taubeChildEnv, taubeHome } from "./home.ts";
import {
  installationTree,
  type Registration,
  registration,
  registrations,
  saveRegistration,
  stageDistribution,
  withAdapterStateLock,
} from "./install.ts";
import { newerVersion, writeCacheFile } from "./registry.ts";
import {
  type RegistryEntry,
  registryIndex,
  targetIdPattern,
} from "./registry-overlay.ts";
import { isActive, listSessions } from "./sessions.ts";
import { isRecord } from "./shared/record.ts";

type Check = {
  lastUpdateCheckAt?: string;
  latestVersion?: string;
  lastUpdateError?: { at: string; message: string };
};
type UpdateState = Check & { hintShown?: true };
const day = 86_400_000;

function root(id: string) {
  return join(taubeHome(), "adapters", id);
}

async function readState(id: string): Promise<UpdateState> {
  try {
    const value: unknown = JSON.parse(
      await readFile(join(root(id), "update.json"), "utf8"),
    );
    if (!isRecord(value)) return {};
    return {
      ...(value.hintShown === true && { hintShown: true }),
      ...(isRecord(value.lastUpdateError) &&
        typeof value.lastUpdateError.at === "string" &&
        typeof value.lastUpdateError.message === "string" && {
          lastUpdateError: {
            at: value.lastUpdateError.at,
            message: value.lastUpdateError.message,
          },
        }),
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

export async function lastCheck(id: string): Promise<Check> {
  const { hintShown: _shown, ...fields } = await readState(id);
  return fields;
}

// Only serialize the small state-file writes. A foreground dispatch must never
// wait for the worker's registry lookup or package download to finish.
function changeState(id: string, change: (state: UpdateState) => boolean) {
  return withAdapterStateLock(`.hint-${id}`, async () => {
    const state = await readState(id);
    if (change(state))
      await writeCacheFile(
        join(root(id), "update.json"),
        JSON.stringify(state),
      );
  });
}

export async function showUpdateHint(id: string) {
  const prior = await readState(id);
  if (!prior.lastUpdateError || prior.hintShown) return;
  await changeState(id, (state) => {
    if (!state.lastUpdateError || state.hintShown) return false;
    console.error(`taube: update ${id}: ${state.lastUpdateError.message}`);
    state.hintShown = true;
    return true;
  });
}

class RecordedUpdateError extends Error {
  readonly at: string;

  constructor(at: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.at = at;
  }
}

function deliverHint(id: string, at: string, text: string, mark: boolean) {
  return changeState(id, (state) => {
    if (state.lastUpdateError?.at !== at || state.hintShown) return false;
    console.error(text);
    if (mark) state.hintShown = true;
    return mark;
  });
}

type HintMessage = string | { at: string; hint: string };

export async function receiveUpdateHint(id: string, message: HintMessage) {
  if (typeof message === "string") {
    console.error(message);
    return;
  }
  try {
    await deliverHint(id, message.at, message.hint, !!process.stderr.isTTY);
  } catch (error) {
    console.error(`taube: update ${id}: ${(error as Error).message}`);
  }
}

export async function reportWorkerFailure(
  id: string,
  error: unknown,
  send?: (message: HintMessage) => void,
) {
  const hint = `taube: update ${id}: ${(error as Error).message}`;
  const message =
    error instanceof RecordedUpdateError ? { at: error.at, hint } : hint;
  if (send) send(message);
  else await receiveUpdateHint(id, message);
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
    if (session.launcher && (session.acpSessionId || isActive(session.status)))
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
    const at = new Date().toISOString();
    await changeState(id, (current) => {
      current.lastUpdateCheckAt = at;
      return true;
    });
    try {
      await refresh();
      delete state.lastUpdateError;
    } catch (error) {
      const failure = new RecordedUpdateError(at, error);
      state.lastUpdateError = { at, message: failure.message };
      throw failure;
    } finally {
      await changeState(id, (current) => {
        current.latestVersion = state.latestVersion;
        current.lastUpdateError = state.lastUpdateError;
        delete current.hintShown;
        return true;
      });
    }

    async function refresh() {
      const index = await registryIndex({
        forDispatch: false,
        forUpdate: true,
      });
      if (index.warning || index.errors.has(id))
        throw new Error(index.warning ?? index.errors.get(id));
      if (index.userEntries.has(id)) return;
      const entry = index.agents.get(id);
      if (!entry) throw new Error(`Missing registry entry for ${id}.`);
      state.latestVersion = entry.version;
      if (npx || !initial || !installationTree(id, initial.command)) return;
      await refreshInstallation(id, initial, entry);
    }
  });
}

async function refreshInstallation(
  id: string,
  initial: NonNullable<Registration["installation"]>,
  entry: RegistryEntry,
) {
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
      const hint = `taube: update ${id}: ${(error as Error).message}`;
      if (error instanceof RecordedUpdateError)
        await deliverHint(id, error.at, hint, true);
      else console.error(hint);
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
  worker.on("message", (message: HintMessage) =>
    receiveUpdateHint(id, message),
  );
  worker.on("error", (error) =>
    console.error(`taube: update ${id}: ${error.message}`),
  );
  worker.channel?.unref();
  worker.unref();
}
