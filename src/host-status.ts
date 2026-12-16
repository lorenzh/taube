import { readdir, readFile, statfs } from "node:fs/promises";
import { availableParallelism, freemem, loadavg } from "node:os";
import { dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import {
  receiverHomeId,
  replayCapability,
  routeFenceCapability,
  verifyReceiverHome,
} from "./config/receiver-home.ts";
import { registrationStatus } from "./dispatch/request-receipt.ts";
import { type HostConfig, readConfig } from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";
import { queuePoolKey } from "./session-queue.ts";
import { listSessions, publishJson } from "./sessions.ts";
import { errorMessage } from "./shared/errors.ts";
import { isRecord } from "./shared/record.ts";
import {
  channelRefusalFix,
  type HostErrorCode,
  type SshHostConfig,
  SshProbeError,
  sshProbe,
} from "./ssh.ts";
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

async function replayInfo(provision: boolean): Promise<{
  features: string[];
  receiverHomeId?: string;
  receiverHomeError?: string;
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
  } catch {
    return { features: [], receiverHomeError: "receiver_home_unverified" };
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
  if (!isRecord(info) || typeof info.protocolVersion !== "number")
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
  let errorCode: HostErrorCode = config ? "unreachable" : "preflight_failed";
  try {
    let info: Info;
    if (config) {
      const raw = await sshProbe(config, tracking, probeEnv);
      errorCode = "invalid_host_info";
      info = parseHostInfo(raw);
    } else info = await hostInfo(tracking, !!probeEnv.TAUBE_REPLAY_BOOTSTRAP);
    return {
      ...common,
      ...(tracking.length && {
        registered: info.registered ?? [],
        missing: info.missing ?? [],
      }),
      features: info.features,
      receiverHomeId: info.receiverHomeId,
      receiverHomeError: info.receiverHomeError,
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
      receiverHomeId: undefined,
      canInitializeReplay: undefined,
      ...hostFailure(name, code, errorMessage(e)),
    };
  }
}
export async function hostList(
  config: Record<string, HostConfig>,
  cached: boolean,
) {
  const file = join(taubeHome(), "host-status.json");
  const key = JSON.stringify([4, config]);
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

type Host = Awaited<ReturnType<typeof describe>>;

export function fixCommand(
  fix: Extract<NonNullable<Host["fix"]>, { argv: string[] }>,
) {
  return fix.argv
    .map((arg) =>
      /^[\w./@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(" ");
}

export function fixHint(
  fix: Extract<NonNullable<Host["fix"]>, { argv: string[] }>,
  name: string,
) {
  const where = fix.runOn === "host" ? ` on ${name}` : "";
  return ` (run${where}: ${fixCommand(fix)})`;
}

export function hostDiagnostic(
  h: Pick<Host, "name" | "errorCode" | "error" | "status">,
) {
  switch (h.errorCode) {
    case "ssh_channel_refused":
      return `ssh_channel_refused. ${channelRefusalFix.message}`;
    case "connection_lost":
      return "connection_lost: The shared SSH connection ended or was replaced. Check the connection before dispatching again.";
    case "host_key_changed":
      return "host_key_changed: verify the host fingerprint independently";
    case "host_key_verification_failed":
      return "host_key_verification_failed: check the SSH host key configuration";
    case "taube_missing":
      return `Taube was not found on ${h.name}. Install a compatible Taube CLI on the host or configure hosts.${h.name}.command.`;
    case "incompatible_protocol":
      return `incompatible_protocol: Use a compatible Taube receiver on ${h.name}.`;
    case "invalid_host_info":
      return "invalid_host_info: Check the receiver's host-info output for malformed data or shell startup banners.";
    case "preflight_failed":
      return `preflight_failed: Check the local Taube configuration and host inspection error (${h.error}).`;
    case "max_sessions_mismatch":
      return `max_sessions_mismatch: maxSessions mismatch for ${h.name}. Check the caller and receiver limits.`;
    case "remote_command_failed":
      return `remote_command_failed: check hosts.${h.name}.command (${h.error})`;
    default:
      if (!h.errorCode) return h.error ?? JSON.stringify(h.status);
      if (h.error === h.errorCode || h.error?.startsWith(`${h.errorCode}: `))
        return h.error;
      return `${h.errorCode}: ${h.error?.replace(/^unreachable: /, "") ?? "Host check failed."}`;
  }
}

export class RemotePreflightError extends Error {
  readonly errorCode: string;
  readonly fix?: typeof channelRefusalFix | null;
  constructor(
    message: string,
    errorCode: string,
    fix?: typeof channelRefusalFix | null,
  ) {
    super(message);
    this.errorCode = errorCode;
    this.fix = fix;
  }
}

export function checkHostStatus(
  h: Awaited<ReturnType<typeof describe>>,
  target?: { id: string; typedId?: string },
) {
  const name = h.name;
  if (h.errorCode) {
    const fix = h.fix;
    if (fix && "argv" in fix)
      throw new RemotePreflightError(
        `${h.errorCode}: run ${fixCommand(fix)} in a terminal`,
        h.errorCode,
      );
    throw new RemotePreflightError(hostDiagnostic(h), h.errorCode, fix);
  }
  if (!target) return;
  const adapters = h.status?.adapters ?? [];
  const adapter =
    adapters.find((a) => a.id === target.typedId) ??
    adapters.find((a) => a.id === target.id);
  if (adapter?.errorCode === "adapter_missing") {
    const hint = adapter.fix ? fixHint(adapter.fix, name) : "";
    throw new RemotePreflightError(
      `Adapter ${adapter.id} is missing on ${name}${hint}`,
      adapter.errorCode,
    );
  }
}
