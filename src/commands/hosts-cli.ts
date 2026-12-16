// Formats host inventory and handles explicit SSH connect and disconnect.
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { type HostConfig, readConfig } from "../dispatch-defaults.ts";
import { failureFix, hostInfo, hostList } from "../host-status.ts";
import { admissionFailure, generationPattern } from "../remote/admission.ts";
import { type ConnectResult, connectExit } from "../remote/connect-result.ts";
import { sshConnect, sshDisconnect } from "../remote/connection.ts";
import { checkEnvironment } from "../remote/host-check.ts";
import type { KeyAgentResult } from "../remote/key-agent.ts";
import { channelRefusalFix } from "../remote/ssh-errors.ts";

const say = (json: boolean | undefined, value: object, line: string) =>
  console.log(json ? JSON.stringify(value) : line);
async function hostConfig(action: string, positionals: string[]) {
  const [name, ...rest] = positionals;
  if (!name || rest.length)
    throw new Error(`Expected one host name: taube hosts ${action} NAME`);
  const hosts = (await readConfig()).hosts ?? {};
  const config = Object.hasOwn(hosts, name) ? hosts[name] : undefined;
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
async function hostCheck(
  host: string,
  config: HostConfig,
  options: {
    requireMaster?: boolean;
    generation?: string;
    readOnly?: boolean;
  } = {},
) {
  const { connection, result } = await checkEnvironment(host, config, options);
  return {
    host,
    ...connection,
    taube: {
      status: result.plan ? "ready" : "failed",
      command: result.plan?.command ?? null,
      version: result.version,
      protocolVersion: result.protocolVersion,
      source: result.plan?.source ?? null,
    },
    node: result.node,
    platform: result.platform,
    errorCode: result.errorCode,
    fix:
      result.errorCode === "connection_lost"
        ? admissionFailure(host, true).fix
        : result.errorCode && failureFix(host, result.errorCode),
  };
}
function checkLine(check: Awaited<ReturnType<typeof hostCheck>>) {
  if (!check.errorCode)
    return `${check.host}: taube ${check.taube.version} ready`;
  const line = `${check.host}: check failed (${check.errorCode})`;
  if (!check.fix) return line;
  return (
    line +
    ("argv" in check.fix
      ? fixHint(check.fix, check.host)
      : ` (${check.fix.message})`)
  );
}
async function checkHost(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      "connected-only": { type: "boolean" },
      "master-generation": { type: "string" },
    },
  });
  const { name, config } = await hostConfig("check", positionals);
  const generation = values["master-generation"];
  if (
    (values["connected-only"] || generation !== undefined) &&
    (!values["connected-only"] || !generationPattern.test(generation ?? ""))
  )
    throw new Error("Use --connected-only with one valid --master-generation");
  const check = await hostCheck(name, config, {
    requireMaster: !!generation,
    generation,
  });
  say(values.json, check, checkLine(check));
  return check.errorCode ? 1 : 0;
}
async function offerKey(name: string) {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    return await new Promise<boolean>((resolve) => {
      prompt.once("close", () => resolve(false));
      prompt.question(
        `Keep the key for ${name} in the SSH agent? [y/N] `,
        (answer) => resolve(/^y(?:es)?$/i.test(answer.trim())),
      );
    });
  } finally {
    prompt.close();
  }
}

function agentLine(name: string, keyAgent: KeyAgentResult) {
  if (keyAgent.status === "skipped") return;
  if (keyAgent.status === "ready") return "SSH agent: ready.";
  const failure = keyAgent.errorCode ? " (key_add_failed)" : "";
  const prefix = `SSH agent: ${keyAgent.status}${failure}. The SSH connection remains available.`;
  if (keyAgent.status === "unknown")
    return `${prefix} To try retaining the key again, run taube hosts disconnect ${name} and taube hosts connect ${name} --add-key.`;
  const platformHint: Record<string, string> = {
    linux: "On Linux or WSL, keychain can manage an agent.",
    darwin: "On macOS, see UseKeychain in the system ssh_config manual.",
    win32: "On Windows, start the OpenSSH Authentication Agent service.",
  };
  return `${prefix} ${platformHint[process.platform] ?? "Start a local SSH agent."}`;
}

function connectionPersistence(raw?: string) {
  const persist = raw ?? "8h";
  if (
    persist !== "forever" &&
    (!/^(?:\d+[smhdw]?)+$/i.test(persist) || !/[1-9]/.test(persist))
  )
    throw new Error(
      "--persist expects a nonzero OpenSSH time such as 30m, 8h or 1d, or forever",
    );
  return persist;
}

function printConnect(
  json: boolean | undefined,
  result: ConnectResult<Awaited<ReturnType<typeof hostCheck>> | null>,
) {
  const { host, status, persist, check, keyAgent } = result;
  const until =
    persist === "forever" ? "it closes" : `it has been idle for ${persist}`;
  say(
    json,
    result,
    status === "connected"
      ? `${host}: connected; Taube reuses this SSH connection until ${until}.`
      : `${host}: already connected`,
  );
  if (json) return;
  if (check) console.log(checkLine(check));
  const agent = agentLine(host, keyAgent);
  if (agent) console.log(agent);
}

async function connectHost(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      persist: { type: "string" },
      json: { type: "boolean" },
      "no-check": { type: "boolean" },
      "add-key": { type: "boolean" },
      install: { type: "boolean" },
    },
  });
  const { name, config } = await hostConfig("connect", positionals);
  if (values["no-check"] && values.install)
    throw new Error("--no-check and --install cannot be combined");
  if (values.install) throw new Error("--install is unavailable");
  const persist = connectionPersistence(values.persist);
  if (!values.json && !process.stdin.isTTY)
    console.error(
      "taube hosts connect: no terminal; SSH cannot ask for a passphrase or password.",
    );
  const { status, keyAgent } = await sshConnect(
    config,
    persist === "forever" ? "yes" : persist,
    {
      addKey: values["add-key"],
      offer:
        process.stdin.isTTY && process.stderr.isTTY
          ? () => offerKey(name)
          : undefined,
    },
  );
  const check = values["no-check"]
    ? null
    : await hostCheck(name, config, { requireMaster: true, readOnly: true });
  const result: ConnectResult<typeof check> = {
    host: name,
    status,
    persist,
    check,
    keyAgent,
    keySetup: { status: "skipped" },
  };
  printConnect(values.json, result);
  return connectExit(result);
}
type Host = Awaited<ReturnType<typeof hostList>>["hosts"][number];
type CommandFix = Extract<NonNullable<Host["fix"]>, { argv: string[] }>;

export function fixCommand(fix: CommandFix) {
  return fix.argv
    .map((arg) =>
      /^[\w./@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(" ");
}

export function fixHint(fix: CommandFix, name: string) {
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

function hostSummary(h: Host) {
  if (h.probeStatus === "not_probed") return "not probed";
  if (h.errorCode || !h.status) return hostDiagnostic(h).replace(/\s+/g, " ");
  const adapters = h.status.adapters.map((adapter) => {
    let state = "unknown";
    if (adapter.authenticated !== null)
      state = adapter.authenticated ? "ok" : "login";
    if (adapter.errorCode)
      return `${adapter.id} ${adapter.errorCode}${adapter.fix ? fixHint(adapter.fix, h.name) : ""}`;
    return `${adapter.id} ${state}`;
  });
  const { used, limit } = h.status.slots;
  return [
    `taube ${h.taubeVersion ?? "unknown"}`,
    adapters.join(", "),
    `slots ${used ?? "?"}/${limit === null ? "∞" : (limit ?? "?")}`,
  ]
    .filter(Boolean)
    .join("  ");
}

function printHosts(hosts: Host[]) {
  for (const h of hosts) {
    const connection =
      h.connection ?? h.connectionErrorCode ?? (h.ssh ? "unknown" : "local");
    const fix = h.fix && "argv" in h.fix ? fixHint(h.fix, h.name) : "";
    console.log(
      `${h.name}  ${connection}  ${hostSummary(h)}${fix}`.replace(
        /[\r\n]+/g,
        " ",
      ),
    );
  }
}
export async function showHosts(command: string, args: string[]) {
  if (command === "hosts" && args[0] === "check")
    return checkHost(args.slice(1));
  if (command === "hosts" && args[0] === "connect")
    return connectHost(args.slice(1));
  if (command === "hosts" && args[0] === "disconnect")
    return disconnectHost(args.slice(1));
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
      ...(command === "hosts" && {
        passive: { type: "boolean" },
        connected: { type: "boolean" },
      }),
    },
  });
  if (command === "host-info") {
    const tracking = process.env.TAUBE_TRACK_SESSIONS;
    console.log(
      JSON.stringify(await hostInfo(tracking && JSON.parse(tracking))),
    );
    return 0;
  }
  let mode: "active" | "passive" | "connected" = "active";
  if (values.connected) mode = "connected";
  else if (values.passive) mode = "passive";
  const result = await hostList((await readConfig()).hosts ?? {}, mode);
  if (values.json) console.log(JSON.stringify(result));
  else printHosts(result.hosts);
  return 0;
}
