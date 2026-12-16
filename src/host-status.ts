import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, freemem, loadavg } from "node:os";
import { dirname, join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { resolveCaller } from "./caller.ts";
import {
  receiverHomeId,
  replayCapability,
  routeFenceCapability,
  verifyReceiverHome,
} from "./config/receiver-home.ts";
import {
  type RequestScope,
  registrationStatus,
} from "./dispatch/request-receipt.ts";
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

export function replayBootstrap(
  env: NodeJS.ProcessEnv,
): RequestScope | undefined {
  const raw = env.TAUBE_REPLAY_BOOTSTRAP;
  if (!raw) return;
  const { flags, dispatcher, requestId } = JSON.parse(raw);
  if (
    typeof dispatcher !== "string" ||
    !dispatcher.trim() ||
    typeof requestId !== "string" ||
    !requestId.trim()
  )
    throw new Error("Missing authorized dispatch scope.");
  return { caller: resolveCaller(env, flags), dispatcher, requestId };
}

async function replayInfo(bootstrap?: RequestScope): Promise<{
  features: string[];
  receiverHomeId?: string;
  receiverHomeError?: string;
  canInitializeReplay?: boolean;
  replayState?: "classic";
}> {
  try {
    const state = bootstrap && (await registrationStatus(bootstrap));
    if (state === "classic") return { features: [], replayState: "classic" };
    const id = await receiverHomeId(state === "absent");
    return id
      ? {
          features: [
            replayCapability,
            routeFenceCapability,
            "repositories-recover",
          ],
          receiverHomeId: id,
        }
      : { features: ["repositories-recover"], canInitializeReplay: true };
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
    ...(tracking.length && {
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

function readStatus(status: Info["status"]) {
  const adapters = status.adapters.map((input): AdapterProjection => {
    const adapter = readHostAdapter(input);
    return adapter.launcherSource === "unavailable"
      ? { ...adapter, ...adapterFinding(readAdapterFix(adapter.id, input.fix)) }
      : adapter;
  });
  const repositories = Array.isArray(status.repositories)
    ? status.repositories
        .filter((url) => typeof url === "string")
        .map(publicRepositoryUrl)
    : [];
  return { ...status, adapters, repositories };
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

type ChannelFix = typeof channelRefusalFix;
function failureFix(
  name: string,
  code: HostErrorCode,
): Fix | ChannelFix | null {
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
      const raw = await sshProbe(config, tracking, {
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
      ...hostFailure(name, code, errorMessage(e)),
      features: undefined,
      replayState: undefined,
      receiverHomeError: undefined,
      receiverHomeId: undefined,
      canInitializeReplay: undefined,
    };
  }
}
async function readCachedHosts(file: string, key: string) {
  try {
    const prior = JSON.parse(await readFile(file, "utf8"));
    const { result }: { result: Result } = prior;
    const previous = JSON.stringify(result);
    for (const host of result.hosts)
      if (host.status) host.status = readStatus(host.status);
    const local = result.hosts.find((host) => host.name === "local")?.status;
    if (local) local.repositories = await repositories();
    if (previous !== JSON.stringify(result))
      await publishJson(file, { key: prior.key, result });
    if (prior.key === key && Date.now() - Date.parse(result.checkedAt) < 5000)
      return result;
  } catch {}
}

export async function hostList(
  config: Record<string, HostConfig>,
  cached: boolean,
) {
  const file = join(taubeHome(), "host-status.json");
  const key = JSON.stringify([3, config]);
  const prior = cached && (await readCachedHosts(file, key));
  if (prior) return prior;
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
export type HostTarget = { id: string; typedId?: string };

function fixCommand(fix: Fix) {
  return fix.argv
    .map((arg) =>
      /^[\w./@-]+$/.test(arg) || arg === "~/.local"
        ? arg
        : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(" ");
}

export function fixHint(fix: NonNullable<Host["fix"]>, name: string) {
  if ("message" in fix) return ` ${fix.message}`;
  const where = fix.runOn === "host" ? ` on ${name}` : "";
  return ` (run${where}: ${fixCommand(fix)})`;
}

export function hostDiagnostic(
  h: Pick<Host, "name" | "errorCode" | "error" | "status">,
) {
  switch (h.errorCode) {
    case "host_key_changed":
      return "host_key_changed: verify the host fingerprint independently";
    case "host_key_verification_failed":
      return "host_key_verification_failed";
    case "taube_missing":
      return `Taube was not found on ${h.name}. Install a compatible Taube CLI on the host or configure hosts.${h.name}.command.`;
    case "incompatible_protocol":
      return `Incompatible host protocol on ${h.name}. Use a compatible Taube receiver.`;
    case "max_sessions_mismatch":
      return `maxSessions mismatch for ${h.name}`;
    case "remote_command_failed":
      return `remote_command_failed: check hosts.${h.name}.command (${h.error})`;
    default:
      return h.error ?? JSON.stringify(h.status);
  }
}

export class RemotePreflightError extends Error {
  readonly errorCode: string;
  readonly fix?: ChannelFix | null;
  constructor(message: string, errorCode: string, fix?: ChannelFix | null) {
    super(message);
    this.errorCode = errorCode;
    this.fix = fix;
  }
}

function hostStatusError(h: Host, code: HostErrorCode) {
  const fix = h.fix;
  const message =
    fix && "runOn" in fix && fix.runOn === "local"
      ? `${code}: run ${fixCommand(fix)} in a terminal`
      : hostDiagnostic(h) + (fix ? fixHint(fix, h.name) : "");
  return new RemotePreflightError(
    message,
    code,
    fix && "message" in fix ? fix : undefined,
  );
}

export function checkHostStatus(h: Host, target?: HostTarget) {
  if (h.errorCode) throw hostStatusError(h, h.errorCode);
  if (!target) return;
  const adapters = h.status?.adapters ?? [];
  const adapter =
    adapters.find((a) => a.id === target.typedId) ??
    adapters.find((a) => a.id === target.id);
  if (adapter?.errorCode === "adapter_missing") {
    const hint = adapter.fix ? fixHint(adapter.fix, h.name) : "";
    throw new RemotePreflightError(
      `Adapter ${adapter.id} is missing on ${h.name}${hint}`,
      adapter.errorCode,
    );
  }
}
