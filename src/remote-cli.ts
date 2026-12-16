import { hostname } from "node:os";
import { parseArgs } from "node:util";
import type { DispatchDefaults, SessionRecord } from "./contract.ts";
import {
  type Defaults,
  effectiveDefaults,
  type HostConfig,
  readConfig,
} from "./dispatch-defaults.ts";
import { describe, hostInfo, hostList } from "./host-status.ts";
import { parseAllowances, parsePermissionMode } from "./permission.ts";
import { mismatch, place } from "./placement.ts";
import { remoteResults } from "./remote-results.ts";
import { isRecord } from "./shared/record.ts";
import {
  bindSshHost,
  channelRefusalFix,
  relay,
  type SshHostConfig,
  sshConnect,
  sshDisconnect,
} from "./ssh.ts";
import { defaultsTarget } from "./targets.ts";
import { rewriteWorktreeArgs } from "./worktree-args.ts";

export type RemoteRequest = {
  defaults: Defaults;
  origin?: SessionRecord["origin"];
  relayResult?: boolean;
  remoteAnswers?: true;
  singleResult?: boolean;
  resolved?: DispatchDefaults;
  reservation?: string;
  repository?: { url: string; ref: string };
};
export function parseOrigin(value: unknown): SessionRecord["origin"] {
  if (!isRecord(value)) return;
  const { hostname } = value;
  if (
    typeof hostname === "string" &&
    hostname.length > 0 &&
    hostname.length <= 64 &&
    !/[^A-Za-z0-9._-]/.test(hostname)
  )
    return { hostname };
}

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
const hostHint: Record<
  string,
  (h: { name: string; ssh?: string | null }) => string
> = {
  auth_required: (h) => `auth_required (run: taube hosts connect ${h.name})`,
  host_key_unknown: (h) =>
    `host_key_unknown (run: taube hosts connect ${h.name} to confirm the host key)`,
  ssh_channel_refused: () =>
    `ssh_channel_refused. ${channelRefusalFix.message}`,
};
function printHosts(hosts: Awaited<ReturnType<typeof hostList>>["hosts"]) {
  for (const h of hosts) {
    const hint = h.error ? hostHint[h.error] : undefined;
    const state = hint ? hint(h) : (h.error ?? JSON.stringify(h.status));
    console.log(
      `${h.name} ${h.description ?? ""} ${h.labels.join(",")} ${state}`,
    );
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
function callerFileOption(name: string, command: string | undefined) {
  if (["result-file", "result-dir", "prompt-file"].includes(name)) return true;
  if (command === "answer") return name === "attach";
  return command === "attachment" && (name === "output" || name === "out");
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
    "question-deadline",
    "question-id",
    "require-caller-tool",
    "require-tool",
    "choose",
    "text",
    "other",
    "comment",
    "attach",
  ];
  const { tokens, positionals } = parseArgs({
    args: rewriteWorktreeArgs(argv),
    allowPositionals: true,
    strict: false,
    tokens: true,
    options: {
      ...Object.fromEntries(
        strings.map((n) => [n, { type: "string", multiple: true }]),
      ),
      out: { type: "string", multiple: true, short: "o" },
      "until-question": { type: "boolean" },
      "include-attachments": { type: "boolean" },
      "include-result": { type: "boolean" },
      "include-response": { type: "boolean" },
      "include-final-response": { type: "boolean" },
    },
  });
  const subcommand = positionals[0];
  const values = new Map<string, string[]>(),
    remove = new Set<number>();
  const localOnly = new Set<number>();
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    values.set(t.name, [...(values.get(t.name) ?? []), t.value ?? ""]);
    const transportOption = remoteFlags.includes(t.name);
    const callerFile = callerFileOption(t.name, subcommand);
    if (!transportOption && !callerFile) continue;
    const indexes = transportOption ? remove : localOnly;
    indexes.add(t.index);
    if (!t.inlineValue && t.value !== undefined) indexes.add(t.index + 1);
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
  config: Record<string, SshHostConfig>,
) {
  if (!Object.hasOwn(config, name)) throw new Error(`Unknown host ${name}.`);
  const h = await describe(name, config[name]);
  if (!h.reachable) {
    const hint = h.error ? hostHint[h.error] : undefined;
    const error = new Error(hint?.(h) ?? h.error ?? "unreachable");
    if (output === "json") {
      const { printPreflightFailure } = await import("./session-cli.ts");
      printPreflightFailure(
        error,
        h.errorCode ??
          (h.error === "auth_required" || h.error === "host_key_unknown"
            ? h.error
            : "unreachable"),
        h.fix,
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

  const { hosts: configured = {}, defaults = {} } = await readConfig();
  const hosts = Object.fromEntries(
    await Promise.all(
      Object.entries(configured)
        .filter(
          ([host, config]) =>
            host === name ||
            (name === "auto" &&
              placement.labels.every((label) =>
                config.labels?.includes(label),
              )),
        )
        .map(
          async ([host, config]) => [host, await bindSshHost(config)] as const,
        ),
    ),
  );
  const target = command === "dispatch" ? p.positionals[0] : undefined;
  const d = effectiveDefaults(
    defaults,
    target ? await defaultsTarget(target) : undefined,
    {
      permissionMode: parsePermissionMode(p.values.get("permission-mode")),
      allow: parseAllowances(p.values.get("allow"), p.values.has("no-allow")),
      model: p.get("model"),
      effort: p.get("effort"),
      mode: p.get("mode"),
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
async function remoteAttachmentRelay(command: string, p: Parsed) {
  if (command !== "sessions") return;
  if (p.positionals[0] === "answer" && p.values.has("attach")) {
    const { attachmentFiles } = await import("./commands/session-questions.ts");
    const files = await attachmentFiles(p.values.get("attach") ?? []);
    const { encodeAttachments } = await import(
      "./sessions/attachment-frames.ts"
    );
    return {
      flags: ["--relay-binary-attachments"],
      input: encodeAttachments(files),
    };
  }
}
type AttachmentRelay = {
  config: HostConfig;
  host: string;
  args: string[];
  env: Record<string, string>;
};

async function downloadRemoteAttachment(
  { config, host, args, env }: AttachmentRelay,
  p: Parsed,
) {
  const directory = p.get("out") ?? p.get("output");
  if (!directory) throw new Error("Supply -o DIR.");
  let metadata: unknown;
  const status = await relay(
    config,
    host,
    [...args, "--relay-attachment-info"],
    env,
    "json",
    undefined,
    async (value) => {
      metadata = value;
    },
  );
  if (status !== 0) return status;
  const { receiveDownload } = await import("./remote/attachment-download.ts");
  const result = await receiveDownload({
    directory,
    id: p.positionals[2],
    metadata,
    transfer: (sink) =>
      relay(config, host, [...args, "--relay-attachment-bytes"], env, { sink }),
  });
  if (result.path) console.log(JSON.stringify({ path: result.path }));
  return result.code;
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
  if (
    command === "sessions" &&
    p.positionals[0] === "wait" &&
    p.values.has("until-question") &&
    [
      "exact-turn",
      "result-file",
      "result-dir",
      "include-result",
      "include-response",
      "include-final-response",
    ].some((flag) => p.values.has(flag))
  )
    throw new Error(
      "--until-question cannot be combined with exact turn or result options.",
    );
  const results = remoteResults(command, p.positionals, p.values);
  if (results) args.push(...results.flags);
  const attachment = await remoteAttachmentRelay(command, p);
  if (attachment) args.push(...attachment.flags);
  const env = {
    ...callerEnv(),
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      ...req,
      origin: parseOrigin({ hostname: hostname().split(".")[0] }),
      singleResult: command === "sessions" && p.values.has("result-file"),
      relayResult: results && command === "dispatch",
    }),
  };
  if (command === "sessions" && p.positionals[0] === "attachment")
    return downloadRemoteAttachment(
      { config: hosts[host], host, args, env },
      p,
    );
  const code = await relay(
    hosts[host],
    host,
    args,
    env,
    attachment ? "json" : (results?.format ?? format(command, p, d)),
    attachment?.input ?? file,
    results?.receive,
  );
  return results ? results.exitCode(code) : code;
}
export async function remoteCommand(
  command: string,
  argv: string[],
  local: (
    args: string[],
    req?: RemoteRequest,
    automaticGroup?: boolean,
  ) => Promise<number>,
) {
  const p = options(argv),
    name = p.get("host") ?? "local";
  if (!name) throw new Error("Specify --host NAME or --host auto.");
  if (command === "dispatch" && name === "auto" && p.values.has("target"))
    return local([command, ...p.args], undefined, true);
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
    const req: RemoteRequest = {
      defaults,
      remoteAnswers: true,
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
