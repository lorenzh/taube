import { parseArgs } from "node:util";
import {
  type Defaults,
  type DispatchDefaults,
  effectiveDefaults,
  type HostConfig,
  readConfig,
} from "./dispatch-defaults.ts";
import { describe, hostInfo, hostList } from "./host-status.ts";
import { parseAllowances, parsePermissionMode } from "./permission.ts";
import { mismatch, place } from "./placement.ts";
import { remoteResults } from "./remote-results.ts";
import { relay } from "./ssh.ts";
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
export async function showHosts(command: string, args: string[]) {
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
  else
    for (const h of result.hosts) {
      const state =
        h.error === "auth_required"
          ? `auth_required (set up key login: ssh-copy-id ${h.ssh})`
          : (h.error ?? JSON.stringify(h.status));
      console.log(
        `${h.name} ${h.description ?? ""} ${h.labels.join(",")} ${state}`,
      );
    }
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
async function checkHost(
  name: string,
  output: "text" | "json",
  config: NonNullable<Awaited<ReturnType<typeof readConfig>>["hosts"]>,
) {
  if (!Object.hasOwn(config, name)) throw new Error(`Unknown host ${name}.`);
  const h = await describe(name, config[name]);
  if (!h.reachable) {
    const error = new Error(h.error ?? "unreachable");
    if (output === "json") {
      const { printPreflightFailure } = await import("./session-cli.ts");
      printPreflightFailure(
        error,
        h.error === "auth_required" ? "auth_required" : "unreachable",
      );
    }
    throw error;
  }
  if (!h.compatible) throw new Error("incompatible host protocol");
  if (mismatch(h, config[name]))
    throw new Error(`maxSessions mismatch for ${name}`);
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
async function destination(command: string, p: Parsed, name: string) {
  const placement = placementArgs(p, name);
  const repo = repository(p);
  if (command !== "dispatch" && (name === "auto" || repo))
    throw new Error("Automatic placement and --repo require dispatch.");

  const { hosts = {}, defaults = {} } = await readConfig();
  const target = command === "dispatch" ? p.positionals[0] : undefined;
  const d = effectiveDefaults(
    defaults,
    target ? await defaultsTarget(target) : undefined,
    {
      permissionMode: parsePermissionMode(p.values.get("permission-mode")),
      allow: parseAllowances(p.values.get("allow")),
      model: p.get("model"),
      effort: p.get("effort"),
      mode: p.values.has("accept-edits") ? "acceptEdits" : p.get("mode"),
      output: p.get("output") as "text" | "json" | undefined,
    },
  );
  if (command === "dispatch" && d.values.permissionMode === "caller")
    throw new Error(
      "Remote dispatch requires --permission-mode deny; caller cannot relay across SSH.",
    );
  if (name !== "auto" && name !== "local" && command === "dispatch")
    await checkHost(name, d.values.output, hosts);
  const reservation =
    name === "auto"
      ? await place({ hosts, target: target ?? "", ...placement })
      : undefined;
  const host = reservation?.host ?? name;
  return { repo, hosts, defaults, reservation, host, d };
}
async function forwardRemote(
  command: string,
  p: Parsed,
  hosts: Record<string, HostConfig>,
  host: string,
  req: RemoteRequest,
  d: DispatchDefaults,
) {
  if (!Object.hasOwn(hosts, host)) throw new Error(`Unknown host ${host}.`);
  const { args, file } = forwarded(command, p);
  const results = remoteResults(command, p.positionals, p.values);
  if (results) args.push(...results.flags);
  const env = {
    ...callerEnv(),
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      ...req,
      singleResult: command === "sessions" && p.values.has("result-file"),
      relayResult: results && command === "dispatch",
    }),
  };
  const code = await relay(
    hosts[host],
    host,
    args,
    env,
    results?.format ?? format(command, p, d),
    file,
    results?.receive,
  );
  return results ? results.exitCode(code) : code;
}
export async function remoteCommand(
  command: string,
  argv: string[],
  local: (args: string[], req?: RemoteRequest) => Promise<number>,
) {
  const p = options(argv),
    name = p.get("host") ?? "local";
  if (!name) throw new Error("Specify --host NAME or --host auto.");
  if (name === "local" && !p.get("repo") && !p.get("ref")) {
    placementArgs(p, name);
    return local([command, ...p.args]);
  }
  const { repo, hosts, defaults, reservation, host, d } = await destination(
    command,
    p,
    name,
  );
  let code = 1;
  try {
    const req = {
      defaults,
      resolved: command === "dispatch" && p.positionals.length ? d : undefined,
      repository: repo,
      reservation: reservation?.id,
    };
    if (host === "local") code = await local([command, ...p.args], req);
    else {
      code = await forwardRemote(command, p, hosts, host, req, d);
    }
    return code;
  } finally {
    await reservation?.finish(code === 0 && p.values.has("detach"));
  }
}
