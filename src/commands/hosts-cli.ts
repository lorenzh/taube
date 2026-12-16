// Formats host inventory and handles explicit SSH connect and disconnect.
import { parseArgs } from "node:util";
import { readConfig } from "../dispatch-defaults.ts";
import { hostInfo, hostList } from "../host-status.ts";
import { sshConnect, sshDisconnect } from "../ssh.ts";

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
  const until =
    persist === "forever" ? "it closes" : `it has been idle for ${persist}`;
  say(
    values.json,
    { host: name, status, persist },
    status === "connected"
      ? `${name}: connected; Taube reuses this SSH connection until ${until}.`
      : `${name}: already connected`,
  );
  return 0;
}
type Host = Awaited<ReturnType<typeof hostList>>["hosts"][number];

export function fixCommand(fix: NonNullable<Host["fix"]>) {
  return fix.argv
    .map((arg) =>
      /^[\w./@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(" ");
}

export function fixHint(fix: NonNullable<Host["fix"]>, name: string) {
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

function hostSummary(h: Host) {
  if (h.probeStatus === "not_probed") return "not probed";
  if (h.errorCode || !h.status)
    return hostDiagnostic(h)
      .replace(
        /^unreachable: /,
        h.errorCode === "unreachable" ? "$&" : `${h.errorCode}: `,
      )
      .replace(/\s+/g, " ");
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
    const fix = h.fix ? fixHint(h.fix, h.name) : "";
    console.log(
      `${h.name}  ${connection}  ${hostSummary(h)}${fix}`.replace(
        /[\r\n]+/g,
        " ",
      ),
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
