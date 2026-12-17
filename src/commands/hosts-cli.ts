// Host inventory, inspection and interactive connection commands.
import { parseArgs } from "node:util";
import { resolveCaller } from "../caller.ts";
import {
  receiverHomeError,
  validReceiverHomeId,
} from "../config/receiver-home.ts";
import { readConfig } from "../dispatch-defaults.ts";
import {
  describe,
  hostDiagnostic,
  hostInfo,
  hostList,
} from "../host-status.ts";

// Re-exported so host diagnostics keep their documented import path.
export { hostDiagnostic };

import { fixHint } from "../shared/host-fix.ts";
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
  const { flags, dispatcher } = JSON.parse(raw) as {
    flags?: Record<string, string[]>;
    dispatcher?: unknown;
  };
  resolveCaller(process.env, flags);
  if (typeof dispatcher !== "string" || !dispatcher.trim())
    throw new Error("Missing authorized dispatcher.");
  return true;
}

function authorizedLookup() {
  const raw = process.env.TAUBE_REPLAY_LOOKUP;
  if (!raw) return;
  return authorizedReplayScope(JSON.parse(raw));
}

function authorizedReplayScope(request: {
  flags?: Record<string, string[]>;
  requestId?: unknown;
  dispatcher?: unknown;
  binding?: unknown;
  generation?: unknown;
}) {
  const { flags, requestId, dispatcher, binding, generation } = request;
  if (
    typeof dispatcher !== "string" ||
    !dispatcher.trim() ||
    typeof requestId !== "string" ||
    !requestId.trim() ||
    typeof binding !== "string" ||
    !binding.trim()
  )
    throw new Error("Missing authorized dispatch scope.");
  return {
    caller: resolveCaller(process.env, flags),
    requestId,
    dispatcher,
    binding,
    generation: typeof generation === "string" ? generation : undefined,
  };
}

async function reportRouteRelease(raw: string) {
  const request = JSON.parse(raw);
  const scope = authorizedReplayScope(request);
  const { releaseReceiverRoute } = await import("../dispatch/route-release.ts");
  try {
    if (!validReceiverHomeId(scope.generation))
      throw receiverHomeError("identity_malformed");
    const proof = await releaseReceiverRoute(
      { ...scope, generation: scope.generation },
      request.registered === true,
    );
    console.log(JSON.stringify({ replayRelease: proof }));
  } catch (error) {
    const { printPreflightFailure } = await import("../session-cli.ts");
    printPreflightFailure(error);
  }
  return 0;
}
