// Host inspection and connection commands keep discovery separate from dispatch.
import { parseArgs } from "node:util";
import { resolveCaller } from "../caller.ts";
import { readConfig } from "../dispatch-defaults.ts";
import { describe, hostInfo, hostList } from "../host-status.ts";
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
  const connected =
    persist === "forever"
      ? `${name}: connected; Taube reuses this SSH connection until it closes.`
      : `${name}: connected; Taube reuses this SSH connection until it has been idle for ${persist}.`;
  say(
    values.json,
    { host: name, status, persist },
    status === "connected" ? connected : `${name}: already connected`,
  );
  return 0;
}
export const hostHint: Record<
  string,
  (h: { name: string; ssh?: string | null }) => string
> = {
  ssh_channel_refused: () =>
    `ssh_channel_refused. ${channelRefusalFix.message}`,
  auth_required: (h) => `auth_required (run: taube hosts connect ${h.name})`,
  host_key_unknown: (h) =>
    `host_key_unknown (run: taube hosts connect ${h.name} to confirm the host key)`,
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
  if (command === "hosts" && args[0] === "check") {
    const { name, config } = await hostConfig(
      "check",
      args.slice(1).filter((arg) => arg !== "--json"),
    );
    const result = await describe(name, config);
    console.log(JSON.stringify(result));
    return result.reachable && result.compatible ? 0 : 1;
  }
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" } },
  });
  if (command === "host-info") {
    return showHostInfo();
  }
  const result = await hostList((await readConfig()).hosts ?? {}, true);
  if (values.json) console.log(JSON.stringify(result));
  else printHosts(result.hosts);
  return 0;
}
async function showHostInfo() {
  const release = process.env.TAUBE_REPLAY_RELEASE;
  if (release) return reportRouteRelease(release);
  console.log(
    JSON.stringify(
      await hostInfo(
        JSON.parse(process.env.TAUBE_TRACK_SESSIONS ?? "[]"),
        authorizedBootstrap(),
        authorizedLookup(),
      ),
    ),
  );
  return 0;
}
function authorizedBootstrap() {
  const raw = process.env.TAUBE_REPLAY_BOOTSTRAP;
  if (!raw) return false;
  const { flags, dispatcher } = JSON.parse(raw);
  resolveCaller(process.env, flags);
  if (typeof dispatcher !== "string" || !dispatcher.trim())
    throw new Error("Missing authorized dispatcher.");
  return true;
}

function authorizedLookup() {
  const raw = process.env.TAUBE_REPLAY_LOOKUP;
  if (!raw) return;
  return authorizedReplayScope(raw);
}

function authorizedReplayScope(raw: string) {
  const { flags, requestId, dispatcher, binding, generation } = JSON.parse(raw);
  if (
    typeof dispatcher !== "string" ||
    !dispatcher.trim() ||
    typeof requestId !== "string" ||
    !requestId.trim()
  )
    throw new Error("Missing authorized dispatch scope.");
  return {
    caller: resolveCaller(process.env, flags),
    requestId,
    dispatcher,
    binding,
    generation,
  };
}

async function reportRouteRelease(raw: string) {
  const scope = authorizedReplayScope(raw);
  const { releaseReceiverRoute } = await import("../dispatch/route-release.ts");
  try {
    const proof = await releaseReceiverRoute(
      scope,
      JSON.parse(raw).registered === true,
    );
    console.log(JSON.stringify({ replayRelease: proof }));
  } catch (error) {
    const { printPreflightFailure } = await import("../session-cli.ts");
    printPreflightFailure(error);
  }
  return 0;
}
