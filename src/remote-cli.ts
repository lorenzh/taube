import { parseArgs } from "node:util";
import type { DispatchDefaults } from "./contract.ts";
import {
  type Defaults,
  effectiveDefaults,
  type HostConfig,
  readConfig,
} from "./dispatch-defaults.ts";
import { describe, hostInfo, hostList } from "./host-status.ts";
import { parseAllowances, parsePermissionMode } from "./permission.ts";
import { place } from "./placement.ts";
import { remoteResults } from "./remote-results.ts";
import { errorMessage } from "./shared/errors.ts";
import { prepareRelay, sshConnect, sshDisconnect } from "./ssh.ts";
import { defaultsTarget } from "./targets.ts";
import { rewriteWorktreeArgs } from "./worktree-args.ts";

export type RemoteRequest = {
  defaults: Defaults;
  relayResult?: boolean;
  singleResult?: boolean;
  resolved?: DispatchDefaults;
  reservation?: string;
  repository?: { url: string; ref: string };
};
const remoteFlags = ["host", "repo", "ref", "host-label", "host-wait-ms"];
const say = (json: boolean | undefined, value: object, line: string) =>
  console.log(json ? JSON.stringify(value) : line);
async function hostConfig(action: string, positionals: string[]) {
  const [name, ...rest] = positionals;
  if (!name || rest.length)
    throw new Error(`Expected one host name: taube hosts ${action} NAME`);
  const config = (await readConfig()).hosts?.[name];
  if (!config)
    throw new Error(
      `Unknown host ${name}. Add it with: taube config set hosts.${name} '{"ssh":"DESTINATION"}'`,
    );
  return { name, config };
}
async function disconnectHost(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" }, force: { type: "boolean" } },
  });
  const { name, config } = await hostConfig("disconnect", positionals);
  const status = (await sshDisconnect(config, values.force))
    ? "disconnected"
    : "not_connected";
  say(
    values.json,
    { host: name, status },
    `${name}: ${status.replace("_", " ")}`,
  );
  return 0;
}
async function connectHost(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { persist: { type: "string" }, json: { type: "boolean" } },
  });
  const { name, config } = await hostConfig("connect", positionals);
  const persist = values.persist ?? "8h";
  if (
    persist !== "forever" &&
    (!/^(?:\d+[smhdw]?)+$/i.test(persist) || !/[1-9]/.test(persist))
  )
    throw new Error(
      "--persist expects a nonzero OpenSSH time such as 30m, 8h or 1d, or forever",
    );
  if (!values.json && !process.stdin.isTTY)
    console.error(
      "taube hosts connect: no terminal; SSH cannot ask for a passphrase or password.",
    );
  const status = await sshConnect(
    config,
    persist === "forever" ? "yes" : persist,
  );
  say(
    values.json,
    { host: name, status, persist },
    status === "connected"
      ? persist === "forever"
        ? `${name}: connected; Taube reuses this SSH connection until it closes.`
        : `${name}: connected; Taube reuses this SSH connection until it has been idle for ${persist}.`
      : `${name}: already connected`,
  );
  return 0;
}
type Host = Awaited<ReturnType<typeof describe>>;

function fixCommand(fix: NonNullable<Host["fix"]>) {
  return fix.argv
    .map((arg) =>
      /^[\w./@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(" ");
}

function fixHint(fix: NonNullable<Host["fix"]>, name: string) {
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

function printHosts(hosts: Awaited<ReturnType<typeof hostList>>["hosts"]) {
  for (const h of hosts) {
    const state = hostDiagnostic(h);
    console.log(
      `${h.name} ${h.description ?? ""} ${h.labels.join(",")} ${state}${h.fix ? fixHint(h.fix, h.name) : ""}`,
    );
    for (const adapter of h.status?.adapters ?? []) {
      if (adapter.errorCode === "adapter_missing" && adapter.fix)
        console.log(
          `  ${adapter.id}: ${adapter.errorCode}${fixHint(adapter.fix, h.name)}`,
        );
    }
  }
}
export async function showHosts(command: string, args: string[]) {
  if (command === "hosts" && args[0] === "connect")
    return connectHost(args.slice(1));
  if (command === "hosts" && args[0] === "disconnect")
    return disconnectHost(args.slice(1));
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" } },
  });
  if (command === "host-info") {
    console.log(
      JSON.stringify(
        await hostInfo(JSON.parse(process.env.TAUBE_TRACK_SESSIONS ?? "[]")),
      ),
    );
    return 0;
  }
  const result = await hostList((await readConfig()).hosts ?? {}, true);
  if (values.json) console.log(JSON.stringify(result));
  else printHosts(result.hosts);
  return 0;
}
function options(argv: string[]) {
  const strings = [
    ...remoteFlags,
    "output",
    "prompt",
    "prompt-file",
    "request-id",
    "session",
    "alias",
    "target",
    "cwd",
    "dispatcher",
    "model",
    "effort",
    "mode",
    "allow",
    "permission-mode",
    "caller-harness",
    "caller-session-id",
    "worktree",
    "worktree-base",
    "queue-timeout-ms",
    "result-file",
    "result-dir",
    "group",
    "id",
    "status",
    "timeout-ms",
    "exact-turn",
    "interrupt-timeout-ms",
    "older-than",
    "remove-worktree",
  ];
  const { tokens, positionals } = parseArgs({
    args: rewriteWorktreeArgs(argv),
    allowPositionals: true,
    strict: false,
    tokens: true,
    options: Object.fromEntries(
      strings.map((n) => [n, { type: "string", multiple: true }]),
    ),
  });
  const values = new Map<string, string[]>(),
    remove = new Set<number>();
  const localOnly = new Set<number>();
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    values.set(t.name, [...(values.get(t.name) ?? []), t.value ?? ""]);
    const transportOption = remoteFlags.includes(t.name);
    const callerFile = ["result-file", "result-dir", "prompt-file"].includes(
      t.name,
    );
    if (!transportOption && !callerFile) continue;
    const indexes = transportOption ? remove : localOnly;
    indexes.add(t.index);
    if (!t.inlineValue) indexes.add(t.index + 1);
  }
  const stripped = argv.filter((_, i) => !remove.has(i));
  const forwarded = argv.filter((_, i) => !remove.has(i) && !localOnly.has(i));
  const get = (k: string) => values.get(k)?.at(-1);
  return {
    get,
    values,
    args: stripped,
    forwarded,
    positionals,
  };
}
type Parsed = ReturnType<typeof options>;
function repository(parsed: Parsed) {
  const url = parsed.get("repo"),
    ref = parsed.get("ref");
  if (url === undefined && ref === undefined) return;
  if (!url || !ref || parsed.values.has("cwd") || parsed.values.has("worktree"))
    throw new Error(
      "Use --repo URL and --ref REF together as the dispatch worktree.",
    );
  return { url, ref };
}
function callerEnv() {
  const env: Record<string, string> = {};
  for (const k of [
    "TAUBE_INHERITED_CALLER_SIGNALS",
    "TAUBE_DISPATCHER",
    "CODEX_THREAD_ID",
    "CODEX_TOOL_CALL_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "GROK_SESSION_ID",
    "GROK_HOOK_EVENT",
    "GROK_EVENT",
  ]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env;
}
function format(cmd: string, p: Parsed, d: DispatchDefaults) {
  if (cmd === "surfaces") return "raw";
  if (cmd === "dispatch")
    return p.values.has("detach") || d.values.output === "json"
      ? "json"
      : "raw";
  if (p.get("output") === "text") return "raw";
  if (
    ["resume", "continue"].includes(p.positionals[0]) &&
    d.values.output !== "json"
  )
    return "raw";
  return ["watch", "turns", "permissions"].includes(p.positionals[0])
    ? "lines"
    : "json";
}
class RemotePreflightError extends Error {
  readonly errorCode: string;
  constructor(message: string, errorCode: string) {
    super(message);
    this.errorCode = errorCode;
  }
}

async function checkHost(
  name: string,
  config: NonNullable<Awaited<ReturnType<typeof readConfig>>["hosts"]>,
  target: Awaited<ReturnType<typeof defaultsTarget>> | undefined,
) {
  if (!Object.hasOwn(config, name))
    throw new RemotePreflightError(`Unknown host ${name}.`, "unknown_host");
  const h = await describe(name, config[name]);
  if (h.errorCode) {
    const message =
      h.fix?.runOn === "local"
        ? `${h.errorCode}: run ${fixCommand(h.fix)} in a terminal`
        : hostDiagnostic(h) + (h.fix ? fixHint(h.fix, name) : "");
    throw new RemotePreflightError(message, h.errorCode);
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
function placementArgs(p: Parsed, name: string) {
  const labels = p.values.get("host-label") ?? [];
  const raw = p.get("host-wait-ms");
  if (name !== "auto" && (labels.length || raw !== undefined))
    throw new Error("--host-label and --host-wait-ms require --host auto");
  const wait = Number(raw ?? 0);
  if (!Number.isSafeInteger(wait) || wait < 0)
    throw new Error("invalid --host-wait-ms");
  return { labels, wait };
}
function forwarded(command: string, p: Parsed) {
  const args = [command, ...p.forwarded];
  if (!p.values.has("prompt-file")) return { args };
  const file = p.get("prompt-file");
  if (!file || p.values.has("prompt"))
    throw new Error("Choose --prompt or --prompt-file");
  return { args, file };
}

function remoteOptions(
  command: string,
  p: Parsed,
  name: string,
  d: DispatchDefaults,
) {
  if (!name) throw new Error("Specify --host NAME or --host auto.");
  const placement = placementArgs(p, name);
  const repo = repository(p);
  if (command !== "dispatch" && (name === "auto" || repo))
    throw new Error("Automatic placement and --repo require dispatch.");
  if (command === "dispatch" && d.values.permissionMode === "caller")
    throw new Error(
      "Remote dispatch requires --permission-mode deny; caller cannot relay across SSH.",
    );
  return { placement, repo };
}

async function reportRemotePreflight(
  command: string,
  output: string | undefined,
  error: unknown,
) {
  if (command !== "dispatch" || output !== "json") return;
  const { printPreflightFailure } = await import("./session-cli.ts");
  printPreflightFailure(
    error,
    error instanceof RemotePreflightError ? error.errorCode : undefined,
  );
}

function usesReceiverProject(p: Parsed) {
  return ["repo", "cwd", "worktree", "session", "alias"].some((key) =>
    p.values.has(key),
  );
}

function dispatchArguments<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new RemotePreflightError(errorMessage(error), "invalid_arguments");
  }
}

async function remoteConfig() {
  try {
    return await readConfig();
  } catch (error) {
    throw new RemotePreflightError(errorMessage(error), "invalid_config");
  }
}

type Preflight = {
  output?: string;
  reservation?: Awaited<ReturnType<typeof place>>;
};

type LocalCommand = (args: string[], req?: RemoteRequest) => Promise<number>;

async function prepareDispatch(
  command: string,
  p: Parsed,
  local: LocalCommand,
  preflight: Preflight,
) {
  const name = p.get("host") ?? "local";
  if (name === "local" && !p.values.has("repo") && !p.values.has("ref")) {
    dispatchArguments(() => placementArgs(p, name));
    return () => local([command, ...p.args]);
  }
  const { hosts = {}, defaults = {} } = await remoteConfig();
  const id = command === "dispatch" ? p.positionals[0] : undefined;
  const target = id ? await defaultsTarget(id) : undefined;
  const d = effectiveDefaults(
    defaults,
    target,
    dispatchArguments(() => ({
      permissionMode: parsePermissionMode(p.values.get("permission-mode")),
      allow: parseAllowances(p.values.get("allow"), p.values.has("no-allow")),
      model: p.get("model"),
      effort: p.get("effort"),
      mode: p.get("mode"),
      output: p.get("output") as "text" | "json" | undefined,
    })),
  );
  preflight.output = d.values.output;
  const { placement, repo } = dispatchArguments(() =>
    remoteOptions(command, p, name, d),
  );
  if (name !== "auto" && name !== "local" && command === "dispatch") {
    // The receiver checks project-specific launchers in the requested directory.
    await checkHost(name, hosts, usesReceiverProject(p) ? undefined : target);
  }
  if (name === "auto")
    preflight.reservation = await place({
      hosts,
      target: id ?? "",
      ...placement,
    });
  const host = preflight.reservation?.host ?? name;
  const req = {
    defaults,
    resolved: id ? d : undefined,
    repository: repo,
    reservation: preflight.reservation?.id,
  };
  if (host === "local") return () => local([command, ...p.args], req);
  if (!Object.hasOwn(hosts, host))
    throw new RemotePreflightError(`Unknown host ${host}.`, "unknown_host");
  return prepareForward(command, p, { config: hosts[host], host, req, d });
}

async function prepareForward(
  command: string,
  p: Parsed,
  {
    config,
    host,
    req,
    d,
  }: {
    config: HostConfig;
    host: string;
    req: RemoteRequest;
    d: DispatchDefaults;
  },
) {
  const { args, file, results } = dispatchArguments(() => ({
    ...forwarded(command, p),
    results: remoteResults(command, p.positionals, p.values),
  }));
  args.push(...(results?.flags ?? []));
  const env = {
    ...callerEnv(),
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      ...req,
      singleResult: command === "sessions" && p.values.has("result-file"),
      relayResult: results && command === "dispatch",
    }),
  };
  const run = await prepareRelay(config, {
    host,
    argv: args,
    env,
    format: results?.format ?? format(command, p, d),
    file,
    receive: results?.receive,
  });
  return async () => {
    const code = await run();
    return results ? results.exitCode(code) : code;
  };
}

export async function remoteCommand(
  command: string,
  argv: string[],
  local: LocalCommand,
) {
  const p = options(argv);
  const preflight: Preflight = { output: p.get("output") };
  let code = 1;
  try {
    let run: () => Promise<number>;
    try {
      run = await prepareDispatch(command, p, local, preflight);
    } catch (error) {
      await reportRemotePreflight(command, preflight.output, error);
      throw error;
    }
    // The local command or SSH receiver owns receipts after the handoff.
    code = await run();
    return code;
  } finally {
    await preflight.reservation?.finish(code === 0 && p.values.has("detach"));
  }
}
