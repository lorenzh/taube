// Formats host inventory and handles explicit SSH connect and disconnect.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { type HostConfig, readConfig } from "../dispatch-defaults.ts";
import { failureFix, hostInfo, hostList } from "../host-status.ts";
import { admissionFailure, generationPattern } from "../remote/admission.ts";
import { sshConnect, sshDisconnect } from "../remote/connection.ts";
import { checkEnvironment } from "../remote/host-check.ts";
import { setupHost } from "../remote/host-setup.ts";
import { channelRefusalFix } from "../remote/ssh-errors.ts";
import { quote } from "../remote/ssh-probe.ts";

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
const setupFlags = {
  install: { type: "boolean" },
  "no-install": { type: "boolean" },
} as const;
type SetupFlags = {
  install?: boolean;
  "no-install"?: boolean;
  "no-check"?: boolean;
};

function validateSetupFlags(values: SetupFlags) {
  if (values.install && (values["no-install"] || values["no-check"])) {
    const conflicting = values["no-check"] ? "--no-check" : "--no-install";
    throw new Error(
      `invalid_arguments: ${conflicting} and --install cannot be combined`,
    );
  }
}
function setupConsent(
  config: HostConfig,
  flags: SetupFlags,
): Parameters<typeof setupHost>[2] {
  return async ({ argv, final, version }) => {
    if (flags.install) return true;
    if (flags["no-install"] || !process.stdin.isTTY) return false;
    const prompt = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    const abort = new AbortController();
    prompt.once("close", () => abort.abort());
    prompt.once("SIGINT", () => abort.abort());
    try {
      console.error(
        `Install Taube ${version} on ${JSON.stringify(config.ssh)} in ${quote(final)}?`,
      );
      console.error(fixCommand({ argv, runOn: "host" }));
      const answer = await prompt.question("Install? [y/N] ", {
        signal: abort.signal,
      });
      return /^(y|yes)$/i.test(answer.trim());
    } catch {
      return false;
    } finally {
      prompt.close();
    }
  };
}
async function hostCheck(
  host: string,
  config: HostConfig,
  flags: SetupFlags,
  options: {
    requireMaster?: boolean;
    generation?: string;
    readOnly?: boolean;
  } = {},
) {
  const initial = await checkEnvironment(host, config, options);
  const {
    check: { connection, result },
    setup,
  } = await setupHost(
    { host, config, generation: initial.connection.masterGeneration },
    initial,
    setupConsent(config, flags),
    !!flags.install,
  );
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
    setup,
  };
}
function checkLine(check: Awaited<ReturnType<typeof hostCheck>>) {
  const setup = check.setup.errorCode
    ? `, setup failed (${check.setup.errorCode})`
    : "";
  if (!check.errorCode)
    return `${check.host}: taube ${check.taube.version} ready${setup}`;
  const line = `${check.host}: check failed (${check.errorCode})${setup}`;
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
      ...setupFlags,
      json: { type: "boolean" },
      "connected-only": { type: "boolean", multiple: true },
      "master-generation": { type: "string", multiple: true },
    },
  });
  validateSetupFlags(values);
  const generations = values["master-generation"];
  const generation = generations?.[0];
  const connected = values["connected-only"];
  if (
    (connected || generations) &&
    (connected?.length !== 1 ||
      generations?.length !== 1 ||
      !generationPattern.test(generation ?? ""))
  )
    throw new Error(
      "invalid_arguments: Use --connected-only with one valid --master-generation",
    );
  const { name, config } = await hostConfig("check", positionals);
  const check = await hostCheck(name, config, values, {
    requireMaster: !!generation,
    generation,
  });
  say(values.json, check, checkLine(check));
  return check.errorCode || check.setup.status === "failed" ? 1 : 0;
}
async function connectHost(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      persist: { type: "string" },
      json: { type: "boolean" },
      "no-check": { type: "boolean" },
      ...setupFlags,
    },
  });
  validateSetupFlags(values);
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
  const check = values["no-check"]
    ? null
    : await hostCheck(name, config, values, {
        requireMaster: true,
        readOnly: true,
      });
  const until =
    persist === "forever" ? "it closes" : `it has been idle for ${persist}`;
  say(
    values.json,
    { host: name, status, persist, check },
    status === "connected"
      ? `${name}: connected; Taube reuses this SSH connection until ${until}.`
      : `${name}: already connected`,
  );
  if (check && !values.json) console.log(checkLine(check));
  return values.install &&
    (check?.errorCode || check?.setup.status === "failed")
    ? 1
    : 0;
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
