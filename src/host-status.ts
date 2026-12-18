import { mkdir, readFile, statfs } from "node:fs/promises";
import { availableParallelism, freemem, loadavg } from "node:os";
import { dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import type { RequestScope } from "./dispatch/request-receipt.ts";
import { type HostConfig, readConfig } from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";
import { generationBoundSessions } from "./remote/admission.ts";
import { inspectConnection } from "./remote/control.ts";
import { replayBootstrap } from "./remote/host-replay.ts";
import {
  lookupReplay,
  type ReplayLookup,
  replayInfo,
} from "./remote/replay-inventory.ts";
import { channelRefusalFix, SshProbeError } from "./remote/ssh-errors.ts";
import { queuePoolKey } from "./session-queue.ts";
import { listSessions, publishJson } from "./sessions.ts";
import { errorMessage } from "./shared/errors.ts";
import { isRecord } from "./shared/record.ts";
import { type HostErrorCode, type SshHostConfig, sshProbe } from "./ssh.ts";
import {
  compactAdapter,
  type HostAdapter,
  readHostAdapter,
} from "./targets/availability.ts";
import { sessionTargetAliases, surfaces } from "./targets.ts";
import { repositoryInventory } from "./worktrees/repository-state.ts";
import { publicRepositoryUrl } from "./worktrees/repository-url.ts";

function slots(limit: number | null, used: number) {
  return {
    limit,
    used,
    free: limit === null ? null : Math.max(0, limit - used),
  };
}
async function repositories() {
  return (await repositoryInventory()).flatMap(({ url }) =>
    url === null ? [] : [url],
  );
}
function spellings(
  t: { id: string; registryId?: string },
  aliases: Map<string, string>,
) {
  return [
    t.id,
    t.registryId,
    ...Array.from(aliases)
      .filter(([, v]) => v === t.registryId)
      .map(([k]) => k),
  ];
}
function poolStatus(
  targets: Awaited<ReturnType<typeof surfaces>>["targets"],
  aliases: Map<string, string>,
  limits: Record<string, number>,
  running: Awaited<ReturnType<typeof listSessions>>,
) {
  const caps = new Map(Object.entries(limits));
  const targetPools: Record<string, string> = Object.create(null);
  const targetSlots: Record<string, ReturnType<typeof slots>> = Object.create(
    null,
  );
  for (const t of targets) {
    const names = spellings(t, aliases);
    for (const name of names) {
      if (!name) continue;
      const pool = queuePoolKey({ ...t, typedId: name }, caps);
      targetPools[name] = pool;
      targetSlots[pool] = slots(limits[pool] ?? null, 0);
    }
  }
  for (const s of running) {
    const pool =
      targetPools[s.dispatchDefaults?.target ?? s.target] ?? s.target;
    const used = (targetSlots[pool]?.used ?? 0) + 1;
    targetSlots[pool] = slots(limits[pool] ?? null, used);
  }
  return { targetPools, targetSlots };
}
type Fix = { argv: string[]; runOn: "host" | "local" };
const installMethods = ["npx", "binary"];

function adapterFix(id: string, method?: string): Fix | null {
  return method && installMethods.includes(method)
    ? { argv: ["taube", "install", id, method], runOn: "host" }
    : null;
}

// A cold home may have several missing ancestors on a different volume from cwd.
async function homeDisk() {
  let directory = taubeHome();
  for (;;) {
    try {
      return await statfs(directory);
    } catch (error) {
      const parent = dirname(directory);
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        parent === directory
      )
        throw error;
      directory = parent;
    }
  }
}

export async function hostInfo(
  tracking?: string[],
  bootstrap?: RequestScope,
  lookup?: ReplayLookup,
) {
  const [config, { targets }, sessions, aliases, repos] = await Promise.all([
    readConfig(),
    surfaces({ full: true }),
    listSessions(),
    sessionTargetAliases(),
    repositories(),
  ]);
  const disk = await homeDisk();
  const limits = (config.maxSessionsPerTarget ?? {}) as Record<string, number>;
  const running = sessions.filter((s) => s.status === "running");
  const { targetPools, targetSlots } = poolStatus(
    targets,
    aliases,
    limits,
    running,
  );
  const adapters = targets.map((target) => {
    const adapter = compactAdapter(target);
    return adapter.launcherSource === "unavailable"
      ? {
          ...adapter,
          ...adapterFinding(adapterFix(adapter.id, target.installMethod)),
        }
      : adapter;
  });
  return {
    ...(tracking && {
      missing: tracking.filter((id) => !sessions.some((s) => s.id === id)),
      registered: sessions
        .filter((s) => tracking.includes(s.id) && s.status !== "queued")
        .map((s) => s.id),
    }),
    ...(await replayInfo(bootstrap)),
    ...(await lookupReplay(lookup)),
    protocolVersion: 1,
    taubeVersion: manifest.version,
    status: {
      running: running.length,
      queued: sessions.filter((s) => s.status === "queued").length,
      slots: slots((config.maxSessions as number) ?? null, running.length),
      targetSlots,
      targetPools,
      loadPerCore: loadavg()[0] / availableParallelism(),
      freeMemoryBytes: freemem(),
      freeDiskBytes: disk.bavail * disk.bsize,
      adapters,
      repositories: repos,
    },
  };
}
type Inspection = Awaited<ReturnType<typeof hostInfo>>;
type AdapterProjection = HostAdapter &
  Partial<ReturnType<typeof adapterFinding>>;
export type Info = Omit<Inspection, "status"> & {
  status: Omit<Inspection["status"], "adapters"> & {
    adapters: AdapterProjection[];
  };
};

function adapterFinding(fix: Fix | null) {
  return { errorCode: "adapter_missing" as const, fix };
}

function readAdapterFix(id: string, value: unknown): Fix | null {
  if (!isRecord(value) || value.runOn !== "host" || !Array.isArray(value.argv))
    return null;
  const [taube, install, target, method] = value.argv;
  if (
    value.argv.length !== 4 ||
    taube !== "taube" ||
    install !== "install" ||
    target !== id ||
    typeof method !== "string" ||
    !installMethods.includes(method)
  )
    return null;
  return { argv: ["taube", "install", id, method], runOn: "host" };
}

function publicSlots(value: Info["status"]["slots"]) {
  const { limit, free, used } = value;
  return { limit, free, used };
}

function readStatus(status: Info["status"]) {
  const adapters = status.adapters.map((input): AdapterProjection => {
    const adapter = readHostAdapter(input);
    return adapter.launcherSource === "unavailable"
      ? { ...adapter, ...adapterFinding(readAdapterFix(adapter.id, input.fix)) }
      : adapter;
  });
  const {
    running,
    queued,
    slots,
    targetSlots,
    targetPools,
    loadPerCore,
    freeMemoryBytes,
    freeDiskBytes,
    repositories,
  } = status;
  return {
    running,
    queued,
    slots: publicSlots(slots),
    targetSlots: Object.fromEntries(
      Object.entries(targetSlots).map(([name, value]) => [
        name,
        publicSlots(value),
      ]),
    ),
    targetPools,
    loadPerCore,
    freeMemoryBytes,
    freeDiskBytes,
    adapters,
    // A legacy receiver can still derive this list from `remote.origin.url`,
    // so every read redacts before the URL reaches output or the cache.
    repositories: Array.isArray(repositories)
      ? repositories
          .filter((url) => typeof url === "string")
          .map(publicRepositoryUrl)
      : [],
  };
}

function describeInfo(info: Info, config?: HostConfig) {
  const compatible = info.protocolVersion === 1;
  const status = compatible ? readStatus(info.status) : null;
  const limit = status?.slots.limit;
  const mismatch =
    config?.maxSessions != null &&
    limit != null &&
    limit !== config.maxSessions;
  const capacityError = mismatch ? ("max_sessions_mismatch" as const) : null;
  return {
    reachable: true,
    compatible,
    taubeVersion: info.taubeVersion ?? null,
    error: null,
    errorCode: compatible ? capacityError : ("incompatible_protocol" as const),
    fix: null,
    status,
  };
}

function slotCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validSlots(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.limit === null || slotCount(value.limit)) &&
    (value.free === null || slotCount(value.free)) &&
    slotCount(value.used)
  );
}

function parseHostInfo(raw: string): Info {
  const info: unknown = JSON.parse(raw);
  if (
    !isRecord(info) ||
    typeof info.protocolVersion !== "number" ||
    (info.taubeVersion != null && typeof info.taubeVersion !== "string")
  )
    throw new Error("Invalid host info");
  if (info.protocolVersion === 1) {
    const status = info.status;
    if (
      !isRecord(status) ||
      !validSlots(status.slots) ||
      !isRecord(status.targetSlots) ||
      !Object.values(status.targetSlots).every(validSlots) ||
      !isRecord(status.targetPools) ||
      !Object.values(status.targetPools).every(
        (pool) => typeof pool === "string",
      ) ||
      !Array.isArray(status.adapters) ||
      !status.adapters.every(
        (adapter) => isRecord(adapter) && typeof adapter.id === "string",
      )
    )
      throw new Error("Invalid host info status");
  }
  return info as Info;
}

function failureFix(
  name: string,
  code: HostErrorCode,
): Fix | typeof channelRefusalFix | null {
  if (code === "ssh_channel_refused") return channelRefusalFix;
  if (code === "auth_required" || code === "host_key_unknown")
    return { argv: ["taube", "hosts", "connect", name], runOn: "local" };
  return null;
}

export function hostFailure(
  name: string,
  errorCode: HostErrorCode,
  error: string,
) {
  return {
    reachable: false,
    compatible: null,
    taubeVersion: null,
    error,
    errorCode,
    fix: failureFix(name, errorCode),
    status: null,
  };
}

function hostIdentity(name: string, config?: HostConfig) {
  return {
    name,
    ssh: config?.ssh ?? null,
    labels: config?.labels ?? [],
    description: config?.description ?? null,
  };
}

export async function describe(
  name: string,
  config?: SshHostConfig,
  tracking?: string[],
  probeEnv: Record<string, string> = {},
) {
  const common = hostIdentity(name, config);
  let errorCode: HostErrorCode = config ? "unreachable" : "preflight_failed";
  try {
    let info: Info;
    if (config) {
      // An inherited bootstrap scope must not reach the receiver: only an
      // explicit probe environment may authorize identity provisioning there.
      const raw = await sshProbe(config, tracking, undefined, {
        TAUBE_REPLAY_BOOTSTRAP: "",
        ...probeEnv,
      });
      errorCode = "invalid_host_info";
      info = parseHostInfo(raw);
    } else {
      const bootstrap = probeEnv.TAUBE_REPLAY_BOOTSTRAP
        ? replayBootstrap({ ...process.env, ...probeEnv })
        : undefined;
      info = await hostInfo(tracking, bootstrap);
    }
    return {
      ...common,
      ...(tracking && {
        registered: info.registered ?? [],
        missing: info.missing ?? [],
      }),
      features: info.features,
      receiverHomeId: info.receiverHomeId,
      receiverHomeError: info.receiverHomeError,
      receiverHomeReason: info.receiverHomeReason,
      canInitializeReplay: info.canInitializeReplay,
      replayState: info.replayState,
      ...describeInfo(info, config),
    };
  } catch (e) {
    const code = e instanceof SshProbeError ? e.errorCode : errorCode;
    return {
      ...common,
      features: undefined,
      replayState: undefined,
      receiverHomeError: undefined,
      receiverHomeReason: undefined,
      receiverHomeId: undefined,
      canInitializeReplay: undefined,
      ...hostFailure(name, code, errorMessage(e)),
    };
  }
}
type Observation = Awaited<ReturnType<typeof describe>>;
type Connection = Awaited<ReturnType<typeof inspectConnection>>;
type CacheRow = {
  observation: Observation;
  generationAtProbe: string | null;
  observedAt: number;
};
type InventoryMode = "active" | "passive" | "connected";

async function readInventoryCache(
  file: string,
  key: string,
): Promise<CacheRow[]> {
  try {
    const prior = JSON.parse(await readFile(file, "utf8"));
    if (Array.isArray(prior.rows))
      return prior.key === key
        ? prior.rows.filter((row: CacheRow) => {
            const age = Date.now() - row?.observedAt;
            return (
              age >= 0 &&
              age < 5000 &&
              typeof row.observation?.name === "string"
            );
          })
        : await dropStaleCache(file);
    // A pre-0.9.0 cache kept unredacted receiver URLs under `result.hosts`.
    if (prior.result !== undefined) return await dropStaleCache(file);
  } catch {}
  return [];
}

// Redaction on read alone would leave a credential-bearing legacy URL in the
// file, so an entry this reader cannot use is overwritten rather than kept.
async function dropStaleCache(file: string): Promise<CacheRow[]> {
  await publishJson(file, { key: null, rows: [] });
  return [];
}

function unobserved(name: string, config?: HostConfig) {
  return {
    ...hostIdentity(name, config),
    reachable: null,
    compatible: null,
    taubeVersion: null,
    status: null,
    error: null,
    errorCode: null,
    fix: null,
  };
}

async function inventoryRow(
  entry: [string, HostConfig?],
  mode: InventoryMode,
  prior: CacheRow | undefined,
) {
  const [name, config] = entry;
  const connection = await inspectConnection(config);
  if (mode === "connected" && connection.connection !== "open") return;
  // An ordinary SSH invocation can fall back to a fresh transport. Its
  // result cannot serve as passive evidence for an approved generation.
  const reusable =
    mode === "active"
      ? prior?.generationAtProbe === connection.masterGeneration
      : !config;
  const cached = reusable ? prior : undefined;
  const observation =
    cached?.observation ??
    (mode === "active" ? await describe(name, config) : undefined);
  const current: Connection =
    mode === "active" && config && !cached && connection.masterGeneration
      ? await inspectConnection(config)
      : connection;
  let probeStatus = "not_probed";
  if (observation) probeStatus = observation.reachable ? "probed" : "failed";
  return {
    host: {
      ...(observation ?? unobserved(name, config)),
      ...current,
      probeStatus,
    },
    cache:
      cached ??
      (observation && {
        observation,
        generationAtProbe: connection.masterGeneration,
        observedAt: Date.now(),
      }),
    refreshed: !cached,
  };
}

export async function hostList(
  config: Record<string, HostConfig>,
  mode: InventoryMode,
) {
  const file = join(taubeHome(), "host-status.json");
  const key = JSON.stringify([4, config]);
  const prior = await readInventoryCache(file, key);
  const entries: [string, HostConfig?][] = [
    ["local"],
    ...Object.entries(config),
  ];
  const rows = (
    await Promise.all(
      entries.map((entry) =>
        inventoryRow(
          entry,
          mode,
          prior.find((row) => row.observation.name === entry[0]),
        ),
      ),
    )
  ).filter((row) => row !== undefined);
  const checkedAt = new Date().toISOString();
  if (mode === "active" && rows.some((row) => row.refreshed)) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await publishJson(file, { key, rows: rows.map((row) => row.cache) });
  }
  return {
    schemaVersion: 1,
    checkedAt,
    capabilities: { generationBoundSessions: generationBoundSessions() },
    hosts: rows.map((row) => row.host),
  };
}
export type HostTarget = { id: string; typedId?: string };
