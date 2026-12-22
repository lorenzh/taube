import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { parseCommandArgs } from "./commands/parse-args.ts";
import {
  ConfigError,
  configKind,
  configPath,
  effectiveDefaults,
  readConfig,
  validateValue,
} from "./dispatch-defaults.ts";
import { withFileLock } from "./session-lease.ts";
import { isRecord } from "./shared/record.ts";

function own(obj: unknown, key: string): unknown {
  return isRecord(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined;
}
function parseValue(
  key: string,
  kind: ReturnType<typeof configKind>,
  raw: string,
) {
  if (kind === "allow") return raw === "" ? [] : raw.split(",");
  if (["envValue", "string", "permissionMode", "output"].includes(kind))
    return raw;
  try {
    return JSON.parse(raw);
  } catch {
    throw new ConfigError(key, "expected JSON");
  }
}
function replace(
  root: Record<string, unknown>,
  parts: string[],
  value: unknown,
) {
  let node = root;
  for (const key of parts.slice(0, -1)) {
    const child = own(node, key);
    if (child === undefined && value === undefined) return;
    if (child !== undefined && !isRecord(child))
      throw new ConfigError(parts.join("."), "parent must be an object");
    const next = child ?? {};
    Object.defineProperty(node, key, {
      value: next,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    node = next;
  }
  const last = parts[parts.length - 1];
  if (value === undefined) delete node[last];
  else
    Object.defineProperty(node, last, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
}
function changedValue(
  action: string,
  key: string,
  kind: ReturnType<typeof configKind>,
  raw: string,
  previous: unknown,
) {
  if (action === "unset") return undefined;
  if (action === "set") return parseValue(key, kind, raw);
  if (!["allow", "labels", "command"].includes(kind))
    throw new ConfigError(key, "expected an array path");
  validateValue(kind, [raw], key);
  const items = Array.isArray(previous) ? previous : [];
  if (action === "add") return [...new Set([...items, raw])];
  return previous === undefined ? undefined : items.filter((v) => v !== raw);
}
async function mutate(action: string, key: string, raw: string) {
  const parts = key.split(".");
  if (parts.some((p) => !p)) throw new ConfigError(key, "empty path component");
  const kind = configKind(parts);
  const path = configPath();
  return withFileLock(`${path}.lock`, async () => {
    const config = await readConfig();
    const previous = parts.reduce<unknown>(own, config);
    const value = changedValue(action, key, kind, raw, previous);
    if (value !== undefined) validateValue(kind, value, key);
    replace(config, parts, value);
    if (Object.hasOwn(config, "setupProfiles"))
      validateValue("profiles", config.setupProfiles, "setupProfiles");
    if (Object.hasOwn(config, "hosts"))
      validateValue("hosts", config.hosts, "hosts");
    const tmp = `${path}.${randomUUID()}`;
    try {
      await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
    return { key, value: value ?? null };
  });
}
async function inspect(key?: string) {
  const config = await readConfig();
  // Server URLs, arguments, headers and environment entries can contain secrets.
  if (Object.hasOwn(config, "mcpServers")) config.mcpServers = "[private]";
  const value =
    key === undefined ? config : key.split(".").reduce<unknown>(own, config);
  if (value === undefined) throw new ConfigError(key ?? "", "missing key");
  return { key: key ?? null, value };
}
async function inspectEffective(targetId?: string) {
  const config = await readConfig();
  if (targetId === undefined) return effectiveDefaults(config.defaults);
  const { defaultsTarget } = await import("./targets.ts");
  return effectiveDefaults(config.defaults, await defaultsTarget(targetId));
}
async function execute(
  action: string,
  args: string[],
  effective: boolean,
  targetId?: string,
) {
  if (
    (effective && action !== "list") ||
    (targetId !== undefined && !effective)
  )
    throw new ConfigError("list", "use list --effective [--target ID]");
  if (action === "list" && args.length === 0 && effective) {
    return inspectEffective(targetId);
  }
  if (
    (action === "get" && args.length <= 1) ||
    (action === "list" && !args.length)
  )
    return inspect(args[0]);
  if (
    ["set", "add", "remove", "unset"].includes(action) &&
    args.length === (action === "unset" ? 1 : 2)
  )
    return mutate(action, args[0], args[1]);
  throw new ConfigError(
    "config",
    "expected get [KEY], list, unset KEY or set/add/remove KEY VALUE",
  );
}
function display(result: Awaited<ReturnType<typeof execute>>, output?: string) {
  if (output === "json") console.log(JSON.stringify(result));
  else {
    const shown = result && "value" in result ? result.value : result;
    console.log(
      typeof shown === "string" ? shown : JSON.stringify(shown, null, 2),
    );
  }
}
export async function configCommand(
  _command: string,
  action: string | undefined,
  args: string[],
) {
  const { values, positionals } = parseCommandArgs({
    args,
    allowPositionals: true,
    options: {
      output: { type: "string" },
      effective: { type: "boolean" },
      target: { type: "string" },
    },
  });
  try {
    if (values.output && !["json", "text"].includes(values.output))
      throw new ConfigError("output", "expected text or json");
    const result = await execute(
      action ?? "",
      positionals,
      !!values.effective,
      values.target,
    );
    display(result, values.output);
    return 0;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    if (values.output === "json")
      console.log(
        JSON.stringify({
          error: {
            code: error.code,
            path: error.path,
            message: error.message,
          },
        }),
      );
    else console.error(error.message);
    return 1;
  }
}
