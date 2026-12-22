import { readFile } from "node:fs/promises";
import { join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import type {
  DefaultSource,
  DispatchDefaults,
  PermissionMode,
} from "./contract.ts";
import { taubeHome } from "./home.ts";
import { parseAllowances } from "./permission.ts";
import { isRecord } from "./shared/record.ts";
import type { Target } from "./targets.ts";

export type Settings = {
  permissionMode?: PermissionMode;
  allow?: string[];
  output?: "json" | "text";
  model?: string;
  effort?: string;
  sessionMode?: string;
  /** Deprecated alias of `sessionMode`. Removed in a later release. */
  mode?: string;
  interruptNote?: boolean;
};
export type Defaults = Settings & { targets?: Record<string, Settings> };
export const managedHostVersion = manifest.version;
export type HostConfig = {
  ssh: string;
  description?: string;
  labels?: string[];
  maxSessions?: number | null;
  command?: string[];
};
export type Config = Record<string, unknown> & {
  maxPendingQuestions?: number;
  defaults?: Defaults;
  setupProfiles?: Record<string, import("./worktrees/setup.ts").SetupProfile>;
  hosts?: Record<string, HostConfig>;
  hostPolicies?: Record<string, { autoConnect?: boolean }>;
};

export class ConfigError extends Error {
  readonly code = "invalid_config";
  readonly path: string;
  constructor(path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.path = path;
  }
}

type Kind =
  | "profiles"
  | "profile"
  | "setupEnv"
  | "envValue"
  | "hostPolicies"
  | "hostPolicy"
  | "hosts"
  | "host"
  | "labels"
  | "command"
  | "limit"
  | "settings"
  | "targets"
  | "overrides"
  | "allow"
  | "permissionMode"
  | "output"
  | "string"
  | "limits"
  | "integer"
  | "boolean";

export function isHostName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) &&
    !["auto", "local"].includes(value)
  );
}

function hostKind(parent: Kind, key: string): Kind | undefined {
  if (parent === "hostPolicy")
    return key === "autoConnect" ? "boolean" : undefined;
  if (parent === "hosts" || parent === "hostPolicies") {
    if (!isHostName(key)) return;
    return parent === "hosts" ? "host" : "hostPolicy";
  }
  if (parent === "host")
    return new Map<string, Kind>([
      ["ssh", "string"],
      ["description", "string"],
      ["labels", "labels"],
      ["command", "command"],
      ["maxSessions", "limit"],
    ]).get(key);
}
function profileKind(parent: Kind, key: string): Kind | undefined {
  if (parent === "profiles")
    return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(key) ? "profile" : undefined;
  if (parent === "profile")
    return new Map<string, Kind>([
      ["argv", "command"],
      ["timeoutMs", "integer"],
      ["env", "setupEnv"],
    ]).get(key);
  if (parent === "setupEnv")
    return /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(key) && key.toUpperCase() !== "PATH"
      ? "envValue"
      : undefined;
}
function childKind(parent: Kind, key: string): Kind | undefined {
  if (parent === "profile" || parent === "profiles" || parent === "setupEnv")
    return profileKind(parent, key);
  if (parent.startsWith("host")) return hostKind(parent, key);
  if (parent === "limits") return "integer";
  if (parent === "targets") return "overrides";
  if (parent !== "settings" && parent !== "overrides") return;
  if (["permissionMode", "allow", "output"].includes(key)) return key as Kind;
  if (key === "interruptNote") return "boolean";
  if (parent === "settings" && key === "targets") return "targets";
  if (
    parent === "overrides" &&
    ["model", "effort", "sessionMode", "mode"].includes(key)
  )
    return "string";
}
export function configKind(parts: string[]): Kind {
  const roots = new Map<string, Kind>([
    ["setupProfiles", "profiles"],
    ["defaults", "settings"],
    ["hosts", "hosts"],
    ["hostPolicies", "hostPolicies"],
    ["maxSessions", "integer"],
    ["queueTimeoutMs", "integer"],
    ["maxSessionsPerTarget", "limits"],
  ]);
  let kind = roots.get(parts[0]);
  for (const key of parts.slice(1)) kind = kind && childKind(kind, key);
  if (!kind) throw new ConfigError(parts.join("."), "unknown or read-only key");
  return kind;
}
function validateObject(kind: Kind, value: unknown, path: string) {
  if (!isRecord(value)) throw new ConfigError(path, "expected an object");
  if (kind === "profile" && !Object.hasOwn(value, "argv"))
    throw new ConfigError(`${path}.argv`, "required");
  if (kind === "host" && !Object.hasOwn(value, "ssh"))
    throw new ConfigError(`${path}.ssh`, "required");
  for (const [key, child] of Object.entries(value)) {
    const nested = childKind(kind, key);
    if (!nested) throw new ConfigError(`${path}.${key}`, "unknown key");
    validateValue(nested, child, `${path}.${key}`);
  }
}
function validAllow(value: unknown) {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    return false;
  try {
    parseAllowances(value);
  } catch {
    return false;
  }
  return true;
}
function strings(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.every((i) => typeof i === "string" && !!i.trim() && !i.includes("\0"))
  );
}
const scalars: Partial<Record<Kind, (value: unknown) => boolean>> = {
  envValue: (v) => typeof v === "string" && !v.includes("\0"),
  labels: strings,
  command: (v) => strings(v) && v.length > 0,
  limit: (v) => v === null || !!scalars.integer?.(v),
  allow: validAllow,
  integer: (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
  string: (value) => typeof value === "string" && !!value.trim(),
  output: (value) => value === "text" || value === "json",
  permissionMode: (value) => value === "deny" || value === "caller",
  boolean: (value) => typeof value === "boolean",
};
export function validateValue(kind: Kind, value: unknown, path: string) {
  if (
    [
      "profiles",
      "profile",
      "setupEnv",
      "hostPolicies",
      "hostPolicy",
      "hosts",
      "host",
      "settings",
      "targets",
      "overrides",
      "limits",
    ].includes(kind)
  )
    return validateObject(kind, value, path);
  if (scalars[kind]?.(value)) return;
  throw new ConfigError(path, `invalid ${kind} value`);
}
export const configPath = () => join(taubeHome(), "config.json");
export async function readConfig(): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(configPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new ConfigError("config.json", "invalid JSON");
  }
  if (!isRecord(config))
    throw new ConfigError("config.json", "expected an object");
  if (Object.hasOwn(config, "setupProfiles"))
    validateValue("profiles", config.setupProfiles, "setupProfiles");
  const capacity = config.maxPendingQuestions;
  if (
    capacity !== undefined &&
    (typeof capacity !== "number" ||
      !Number.isSafeInteger(capacity) ||
      capacity < 0)
  )
    throw new ConfigError(
      "maxPendingQuestions",
      "expected a nonnegative integer",
    );
  if (Object.hasOwn(config, "defaults"))
    validateValue("settings", config.defaults, "defaults");
  if (Object.hasOwn(config, "hosts"))
    validateValue("hosts", config.hosts, "hosts");
  if (Object.hasOwn(config, "hostPolicies"))
    validateValue("hostPolicies", config.hostPolicies, "hostPolicies");
  return config;
}
export function effectiveDefaults(
  defaults: Defaults = {},
  target?: Pick<Target, "typedId" | "id" | "registryId">,
  cli: Settings = {},
): DispatchDefaults {
  const targets = defaults.targets ?? {};
  const id = [target?.typedId, target?.id, target?.registryId].find(
    (id) => id !== undefined && Object.hasOwn(targets, id),
  );
  const overrides = id === undefined ? {} : targets[id];
  // A layer that sets only the deprecated `mode` key reads as `sessionMode`,
  // so a newer key in a later layer still wins over an older key below it.
  const layers = (
    [
      ["defaults", defaults],
      ["target", overrides],
      ["cli", cli],
    ] as const
  ).map(
    ([source, settings]) =>
      [
        source,
        settings.sessionMode === undefined && settings.mode !== undefined
          ? { ...settings, sessionMode: settings.mode }
          : settings,
      ] as const,
  );
  const values = {
    permissionMode: "deny" as PermissionMode,
    output: "text" as "text" | "json",
    allow: [] as string[],
    model: null as string | null,
    effort: null as string | null,
    sessionMode: null as string | null,
    mode: null as string | null,
    interruptNote: true,
  };
  const sources: Record<Exclude<keyof Settings, "allow">, DefaultSource> & {
    allow: DefaultSource[];
  } = {
    permissionMode: "builtin",
    output: "builtin",
    model: "builtin",
    effort: "builtin",
    sessionMode: "builtin",
    mode: "builtin",
    interruptNote: "builtin",
    allow: [],
  };
  for (const [source, settings] of layers) {
    for (const key of [
      "permissionMode",
      "output",
      "model",
      "effort",
      "sessionMode",
      "interruptNote",
    ] as const) {
      if (settings[key] === undefined) continue;
      Object.assign(values, { [key]: settings[key] });
      sources[key] = source;
    }
    if (settings.allow?.length) {
      values.allow.push(...settings.allow);
      sources.allow.push(source);
    }
  }
  if (cli.allow?.length === 0) {
    values.allow = [];
    sources.allow = ["cli"];
  }
  values.allow = [...new Set(values.allow)];
  if (!sources.allow.length) sources.allow.push("builtin");
  values.mode = values.sessionMode;
  sources.mode = sources.sessionMode;
  return { target: target?.typedId ?? target?.id ?? null, values, sources };
}
export function resolvedOptions(dispatchDefaults: DispatchDefaults) {
  const {
    model,
    effort,
    sessionMode,
    allow,
    output,
    permissionMode,
    interruptNote,
  } = dispatchDefaults.values;
  return {
    dispatchDefaults,
    model: model ?? undefined,
    effort: effort ?? undefined,
    mode: sessionMode ?? undefined,
    allowances: allow,
    output,
    permissionMode,
    interruptNote,
  };
}
