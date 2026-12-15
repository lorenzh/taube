import { readdir, readFile, statfs } from "node:fs/promises";
import { availableParallelism, freemem, loadavg } from "node:os";
import { dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { type HostConfig, readConfig } from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";
import { queuePoolKey } from "./session-queue.ts";
import { listSessions, publishJson } from "./sessions.ts";
import { errorMessage } from "./shared/errors.ts";
import { isRecord } from "./shared/record.ts";
import { SshProbeError, sshProbe } from "./ssh.ts";
import {
  compactAdapter,
  type HostAdapter,
  readHostAdapter,
} from "./targets/availability.ts";
import { sessionTargetAliases, surfaces } from "./targets.ts";
import { optionalGit, repositoriesDirectory } from "./worktree.ts";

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
type Fix = { argv: string[]; runOn: "host" | "local" };
const installMethods = ["npx", "binary", "uvx"];

function adapterFix(
  id: string,
  distribution: { npx?: unknown; binary?: unknown; uvx?: unknown } | undefined,
): Fix | null {
  const method = installMethods.find(
    (kind) => distribution && Object.hasOwn(distribution, kind),
  );
  return method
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

export async function hostInfo(tracking: string[] = []) {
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
    return adapter.available
      ? adapter
      : {
          ...adapter,
          ...adapterFinding(
            adapterFix(adapter.id, target.registry?.distribution),
          ),
        };
  });
  return {
    ...(tracking.length && {
      missing: tracking.filter((id) => !sessions.some((s) => s.id === id)),
      registered: sessions
        .filter((s) => tracking.includes(s.id) && s.status !== "queued")
        .map((s) => s.id),
    }),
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

function readStatus(status: Info["status"]) {
  const adapters = status.adapters.map((input): AdapterProjection => {
    const adapter = readHostAdapter(input);
    return adapter.launcherSource === "unavailable"
      ? { ...adapter, ...adapterFinding(readAdapterFix(adapter.id, input.fix)) }
      : adapter;
  });
  return { ...status, adapters };
}

const installTaube: Fix = {
  argv: [
    "npm",
    "i",
    "-g",
    "--prefix",
    "~/.local",
    `${manifest.name}@${manifest.version}`,
  ],
  runOn: "host",
};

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
    fix: compatible ? null : installTaube,
    status,
  };
}

function parseHostInfo(raw: string): Info {
  const info: unknown = JSON.parse(raw);
  if (!isRecord(info) || typeof info.protocolVersion !== "number")
    throw new Error("Invalid host info");
  if (info.protocolVersion === 1) {
    const status = info.status;
    if (
      !isRecord(status) ||
      !isRecord(status.slots) ||
      !isRecord(status.targetSlots) ||
      !isRecord(status.targetPools) ||
      !Array.isArray(status.adapters) ||
      !status.adapters.every(
        (adapter) => isRecord(adapter) && typeof adapter.id === "string",
      )
    )
      throw new Error("Invalid host info status");
  }
  return info as Info;
}

function failureFix(name: string, code: string): Fix | null {
  if (code === "auth_required" || code === "host_key_unknown")
    return { argv: ["taube", "hosts", "connect", name], runOn: "local" };
  return code === "taube_missing" ? installTaube : null;
}

export async function describe(
  name: string,
  config?: HostConfig,
  tracking: string[] = [],
) {
  const common = {
    name,
    ssh: config?.ssh ?? null,
    labels: config?.labels ?? [],
    description: config?.description ?? null,
  };
  let errorCode: "unreachable" | "taube_failed" | "invalid_host_info" = config
    ? "unreachable"
    : "taube_failed";
  try {
    let info: Info;
    if (config) {
      const raw = await sshProbe(config, tracking);
      errorCode = "invalid_host_info";
      info = parseHostInfo(raw);
    } else info = await hostInfo(tracking);
    return {
      ...common,
      ...(tracking.length && {
        registered: info.registered ?? [],
        missing: info.missing ?? [],
      }),
      ...describeInfo(info, config),
    };
  } catch (e) {
    const code = e instanceof SshProbeError ? e.errorCode : errorCode;
    return {
      ...common,
      reachable: false,
      compatible: null,
      taubeVersion: null,
      error: errorMessage(e),
      errorCode: code,
      fix: failureFix(name, code),
      status: null,
    };
  }
}
export async function hostList(
  config: Record<string, HostConfig>,
  cached: boolean,
) {
  const file = join(taubeHome(), "host-status.json");
  const key = JSON.stringify([2, config]);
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
