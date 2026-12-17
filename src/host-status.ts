import { readdir, readFile, statfs } from "node:fs/promises";
import { availableParallelism, freemem, loadavg } from "node:os";
import { dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import {
  type ReceiverHomeReason,
  receiverHomeId,
  receiverHomeReason,
  replayCapability,
  routeFenceCapability,
  verifyReceiverHome,
} from "./config/receiver-home.ts";
import { registrationStatus } from "./dispatch/request-receipt.ts";
import { type HostConfig, readConfig } from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";
import { queuePoolKey } from "./session-queue.ts";
import { listSessions, publishJson } from "./sessions.ts";
import { channelRefusalFix, type SshHostConfig, sshProbe } from "./ssh.ts";
import {
  compactAdapter,
  type HostAdapter,
  readHostAdapter,
} from "./targets/availability.ts";
import { sessionTargetAliases, surfaces } from "./targets.ts";
import { optionalGit, repositoriesDirectory } from "./worktree.ts";

// Host errors a user can act on carry their remedy wherever they surface.
export const hostHint: Record<
  string,
  (h: { name: string; ssh?: string | null }) => string
> = {
  ssh_channel_refused: () =>
    `ssh_channel_refused. ${channelRefusalFix.message}`,
  auth_required: (h) => `auth_required (run: taube hosts connect ${h.name})`,
  host_key_unknown: (h) =>
    `host_key_unknown (run: taube hosts connect ${h.name} to confirm the host key)`,
};

function slots(limit: number | null, used: number) {
  return {
    limit,
    used,
    free: limit === null ? null : Math.max(0, limit - used),
  };
}
async function repositories() {
  const dir = repositoriesDirectory();
  const names = await readdir(dir).catch((e) => {
    if (e.code === "ENOENT") return [] as string[];
    throw e;
  });
  const urls = await Promise.all(
    names
      .filter((n) => /^[a-f0-9]{64}$/.test(n))
      .map(async (n) =>
        (
          await optionalGit(
            join(dir, n),
            1,
            "config",
            "--get",
            "remote.origin.url",
          )
        )?.trimEnd(),
      ),
  );
  return urls.filter((url): url is string => url !== undefined);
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

async function replayInfo(provision: boolean): Promise<{
  features: string[];
  receiverHomeId?: string;
  receiverHomeError?: string;
  receiverHomeReason?: ReceiverHomeReason;
  canInitializeReplay?: boolean;
}> {
  try {
    const id = await receiverHomeId(provision);
    return id
      ? {
          features: [replayCapability, routeFenceCapability],
          receiverHomeId: id,
        }
      : { features: [], canInitializeReplay: true };
  } catch (error) {
    return {
      features: [],
      receiverHomeError: "receiver_home_unverified",
      receiverHomeReason: receiverHomeReason(error),
    };
  }
}

type ReplayLookup = Parameters<typeof registrationStatus>[0] & {
  binding: string;
};

async function lookupReplay(lookup?: ReplayLookup) {
  if (!lookup) return {};
  try {
    await verifyReceiverHome(lookup.binding);
    return { replayState: await registrationStatus(lookup) };
  } catch {
    return { replayState: "unverified" as const };
  }
}

export async function hostInfo(
  tracking: string[] = [],
  provision = false,
  lookup?: ReplayLookup,
) {
  const [config, { targets }, sessions, aliases, repos] = await Promise.all([
    readConfig(),
    surfaces(),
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
  const adapters = targets.map(compactAdapter);
  return {
    ...(tracking.length && {
      missing: tracking.filter((id) => !sessions.some((s) => s.id === id)),
      registered: sessions
        .filter((s) => tracking.includes(s.id) && s.status !== "queued")
        .map((s) => s.id),
    }),
    ...(await replayInfo(provision)),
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
export type Info = Omit<Inspection, "status"> & {
  status: Omit<Inspection["status"], "adapters"> & { adapters: HostAdapter[] };
};

function readStatus(status: Info["status"]) {
  return { ...status, adapters: status.adapters.map(readHostAdapter) };
}
export async function describe(
  name: string,
  config?: SshHostConfig,
  tracking: string[] = [],
  probeEnv: Record<string, string> = {},
) {
  const common = {
    name,
    ssh: config?.ssh ?? null,
    labels: config?.labels ?? [],
    description: config?.description ?? null,
  };
  try {
    const info: Info = config
      ? JSON.parse(await sshProbe(config, tracking, probeEnv))
      : await hostInfo(tracking, !!probeEnv.TAUBE_REPLAY_BOOTSTRAP);
    return {
      ...common,
      ...(tracking.length && {
        registered: info.registered ?? [],
        missing: info.missing ?? [],
      }),
      features: info.features,
      receiverHomeId: info.receiverHomeId,
      receiverHomeError: info.receiverHomeError,
      receiverHomeReason: info.receiverHomeReason,
      canInitializeReplay: info.canInitializeReplay,
      replayState: info.replayState,
      reachable: true,
      compatible: info.protocolVersion === 1,
      taubeVersion: info.taubeVersion ?? null,
      error: null,
      errorCode: undefined,
      fix: undefined,
      status: info.protocolVersion === 1 ? readStatus(info.status) : null,
    };
  } catch (e) {
    const error = (e as Error).message;
    return {
      ...common,
      reachable: false,
      features: undefined,
      replayState: undefined,
      receiverHomeError: undefined,
      receiverHomeReason: undefined,
      receiverHomeId: undefined,
      canInitializeReplay: undefined,
      compatible: null,
      taubeVersion: null,
      error,
      ...(error === "ssh_channel_refused" && {
        errorCode: error,
        fix: channelRefusalFix,
      }),
      ...(error === "connection_lost" && { errorCode: error, fix: null }),
      status: null,
    };
  }
}
export async function hostList(
  config: Record<string, HostConfig>,
  cached: boolean,
) {
  const file = join(taubeHome(), "host-status.json");
  const key = JSON.stringify(config);
  if (cached) {
    try {
      const prior = JSON.parse(await readFile(file, "utf8"));
      if (
        prior.key === key &&
        Date.now() - Date.parse(prior.result.checkedAt) < 5000
      ) {
        const { result }: { result: Result } = prior;
        for (const host of result.hosts)
          if (host.status) host.status = readStatus(host.status);
        return result;
      }
    } catch {}
  }
  const hosts = await Promise.all([
    describe("local"),
    ...Object.entries(config).map(([n, h]) => describe(n, h)),
  ]);
  const result = {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    hosts,
  };
  if (cached) await publishJson(file, { key, result });
  return result;
}
type Result = {
  schemaVersion: number;
  checkedAt: string;
  hosts: Awaited<ReturnType<typeof describe>>[];
};
