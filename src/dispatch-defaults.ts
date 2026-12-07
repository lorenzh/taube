import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";
import { type PermissionMode, parseAllowances } from "./permission.ts";
import type { Target } from "./targets.ts";

export type Settings = {
  permissionMode?: PermissionMode;
  allow?: string[];
  output?: "json" | "text";
  model?: string;
  effort?: string;
  mode?: string;
  interruptNote?: boolean;
};
export type Defaults = Settings & { targets?: Record<string, Settings> };
export type Config = Record<string, unknown> & { defaults?: Defaults };

export class ConfigError extends Error {
  readonly code = "invalid_config";
  readonly path: string;
  constructor(path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.path = path;
  }
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type Kind =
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
function childKind(parent: Kind, key: string): Kind | undefined {
  if (parent === "limits") return "integer";
  if (parent === "targets") return "overrides";
  if (parent !== "settings" && parent !== "overrides") return;
  if (["permissionMode", "allow", "output"].includes(key)) return key as Kind;
  if (key === "interruptNote") return "boolean";
  if (parent === "settings" && key === "targets") return "targets";
  if (parent === "overrides" && ["model", "effort", "mode"].includes(key))
    return "string";
}
export function configKind(parts: string[]): Kind {
  const roots = new Map<string, Kind>([
    ["defaults", "settings"],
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
  if (!object(value)) throw new ConfigError(path, "expected an object");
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
const scalars: Partial<Record<Kind, (value: unknown) => boolean>> = {
  allow: validAllow,
  integer: (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
  string: (value) => typeof value === "string" && !!value.trim(),
  output: (value) => value === "text" || value === "json",
  permissionMode: (value) => value === "deny" || value === "caller",
  boolean: (value) => typeof value === "boolean",
};
export function validateValue(kind: Kind, value: unknown, path: string) {
  if (["settings", "targets", "overrides", "limits"].includes(kind))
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
  if (!object(config))
    throw new ConfigError("config.json", "expected an object");
  if (Object.hasOwn(config, "defaults"))
    validateValue("settings", config.defaults, "defaults");
  return config;
}
type Source = "cli" | "target" | "defaults" | "builtin";
export function effectiveDefaults(
  defaults: Defaults = {},
  target?: Pick<Target, "typedId" | "id" | "registryId">,
  cli: Settings = {},
) {
  const targets = defaults.targets ?? {};
  const id = [target?.typedId, target?.id, target?.registryId].find(
    (id) => id !== undefined && Object.hasOwn(targets, id),
  );
  const overrides = id === undefined ? {} : targets[id];
  const layers = [
    ["defaults", defaults],
    ["target", overrides],
    ["cli", cli],
  ] as const;
  const values = {
    permissionMode: "deny" as PermissionMode,
    output: "text" as "text" | "json",
    allow: [] as string[],
    model: null as string | null,
    effort: null as string | null,
    mode: null as string | null,
    interruptNote: true,
  };
  const sources: Record<Exclude<keyof Settings, "allow">, Source> & {
    allow: Source[];
  } = {
    permissionMode: "builtin",
    output: "builtin",
    model: "builtin",
    effort: "builtin",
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
      "mode",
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
  values.allow = [...new Set(values.allow)];
  if (!sources.allow.length) sources.allow.push("builtin");
  return { target: target?.typedId ?? target?.id ?? null, values, sources };
}
export type DispatchDefaults = ReturnType<typeof effectiveDefaults>;
export function resolvedOptions(dispatchDefaults: DispatchDefaults) {
  const { model, effort, mode, allow, output, permissionMode, interruptNote } =
    dispatchDefaults.values;
  return {
    dispatchDefaults,
    model: model ?? undefined,
    effort: effort ?? undefined,
    mode: mode ?? undefined,
    allowances: allow,
    output,
    permissionMode,
    interruptNote,
  };
}
