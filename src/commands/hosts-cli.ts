// Host inventory rendering and interactive connection commands.
import { parseArgs } from "node:util";
import { readConfig } from "../dispatch-defaults.ts";
import { type describe, hostInfo, hostList } from "../host-status.ts";
import { channelRefusalFix, sshConnect, sshDisconnect } from "../ssh.ts";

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
  const lifetime =
    persist === "forever"
      ? "until it closes"
      : `until it has been idle for ${persist}`;
  say(
    values.json,
    { host: name, status, persist },
    status === "connected"
      ? `${name}: connected; Taube reuses this SSH connection ${lifetime}.`
      : `${name}: already connected`,
  );
  return 0;
}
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

function printHosts(hosts: Awaited<ReturnType<typeof hostList>>["hosts"]) {
  for (const h of hosts) {
    const state = hostDiagnostic(h);
    console.log(
      `${h.name} ${h.description ?? ""} ${h.labels.join(",")} ${state}${h.fix && "argv" in h.fix ? fixHint(h.fix, h.name) : ""}`,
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
