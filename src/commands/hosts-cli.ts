// Formats host inventory and handles explicit SSH connect and disconnect.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { resolveCaller } from "../caller.ts";
import {
  receiverHomeError,
  validReceiverHomeId,
} from "../config/receiver-home.ts";
import { type HostConfig, readConfig } from "../dispatch-defaults.ts";
import { describe, failureFix, hostInfo, hostList } from "../host-status.ts";
import { admissionFailure, generationPattern } from "../remote/admission.ts";
import { type ConnectResult, connectExit } from "../remote/connect-result.ts";
import { sshConnect, sshDisconnect } from "../remote/connection.ts";
import { checkEnvironment } from "../remote/host-check.ts";
import { hostDiagnostic } from "../remote/host-diagnostic.ts";
import { parseHostInfo } from "../remote/host-info-reader.ts";
import { setupHost } from "../remote/host-setup.ts";
import type { KeyAgentResult } from "../remote/key-agent.ts";
import { quote } from "../remote/ssh-probe.ts";
import { fixCommand, fixHint } from "../shared/host-fix.ts";

// Re-exported so host diagnostics keep their documented import path.
export { hostDiagnostic };

const say = (json: boolean | undefined, value: object, line: string) =>
  console.log(json ? JSON.stringify(value) : line);
async function hostConfig(action: string, positionals: string[]) {
  const [name, ...rest] = positionals;
  if (!name || rest.length)
    throw new Error(`Expected one host name: taube hosts ${action} NAME`);
  // An explicit command must stay distinguishable from an omitted default.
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

// Setup and its suppression are separate intents. Reject a request that
// claims both before any transport or destination work starts.
function validateSetupFlags(values: SetupFlags) {
  if (values.install && (values["no-install"] || values["no-check"])) {
    const conflicting = values["no-check"] ? "--no-check" : "--no-install";
    throw new Error(
      `invalid_arguments: ${conflicting} and --install cannot be combined`,
    );
  }
}

// Consent covers the displayed transaction only, so the prompt shows the
// destination, the exact version, the final directory and the npm argv.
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

// A verified older receiver has no proven read-only entry. Name that
// limitation where the caller asked for the check.
function inspectionMode(plan: unknown, readOnly?: boolean) {
  if (!plan) return null;
  return readOnly ? "read-only" : "legacy";
}

// An explicit check still answers what the receiver reports about replay, so
// those fields stay where `taube hosts check` has always published them.
function receiverFacts(raw?: string) {
  if (!raw) return {};
  try {
    const info = parseHostInfo(raw);
    return {
      features: info.features,
      receiverHomeId: info.receiverHomeId,
      receiverHomeError: info.receiverHomeError,
      receiverHomeReason: info.receiverHomeReason,
      canInitializeReplay: info.canInitializeReplay,
      replayState: info.replayState,
    };
  } catch {
    return {};
  }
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
    ...receiverFacts(result.raw),
    taube: {
      status: result.plan ? "ready" : "failed",
      command: result.plan?.command ?? null,
      version: result.version,
      protocolVersion: result.protocolVersion,
      source: result.plan?.source ?? null,
      inspection: inspectionMode(result.plan, result.readOnly),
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
  if (!check.errorCode) {
    const legacy =
      check.taube.inspection === "legacy"
        ? "; legacy inspection, so automatic placement withholds this host"
        : "";
    return `${check.host}: taube ${check.taube.version} ready${setup}${legacy}`;
  }
  const line = `${check.host}: check failed (${check.errorCode})${setup}`;
  if (!check.fix) return line;
  return (
    line +
    ("argv" in check.fix
      ? fixHint({ argv: check.fix.argv, runOn: "local" }, check.host)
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
      "connected-only": { type: "boolean" },
      "master-generation": { type: "string" },
    },
  });
  validateSetupFlags(values);
  const { name, config } = await hostConfig("check", positionals);
  const generation = values["master-generation"];
  if (
    (values["connected-only"] || generation !== undefined) &&
    (!values["connected-only"] || !generationPattern.test(generation ?? ""))
  )
    throw new Error(
      "invalid_arguments: Use --connected-only with one valid --master-generation",
    );
  const check = await hostCheck(name, config, values, {
    requireMaster: !!generation,
    generation,
  });
  say(values.json, check, checkLine(check));
  return check.errorCode || check.setup.status === "failed" ? 1 : 0;
}
async function offerKey(name: string) {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  const abort = new AbortController();
  prompt.once("close", () => abort.abort());
  prompt.once("SIGINT", () => abort.abort());
  try {
    const answer = await prompt.question(
      `Keep the key for ${name} in the SSH agent? [y/N] `,
      { signal: abort.signal },
    );
    return /^(y|yes)$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    prompt.close();
  }
}

function agentLine(
  name: string,
  status: ConnectResult<unknown>["status"],
  keyAgent: KeyAgentResult,
) {
  if (keyAgent.status === "skipped") return;
  if (keyAgent.status === "ready") return "SSH agent: ready.";
  const failure = keyAgent.errorCode ? " (key_add_failed)" : "";
  const prefix = `SSH agent: ${keyAgent.status}${failure}. The SSH connection remains available.`;
  // Only a new master authenticates, so repeating the command helps just
  // when this one reused an existing connection.
  if (keyAgent.status === "unknown")
    return status === "already_connected"
      ? `${prefix} Reusing this connection performs no fresh authentication. To try retaining the key again, run taube hosts disconnect ${name} and taube hosts connect ${name} --add-key.`
      : `${prefix} The SSH retention policy or the identity match was inconclusive.`;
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
  const agent = agentLine(host, status, keyAgent);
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
      ...setupFlags,
    },
  });
  validateSetupFlags(values);
  const { name, config } = await hostConfig("connect", positionals);
  const persist = connectionPersistence(values.persist);
  if (!values.json && !process.stdin.isTTY)
    console.error(
      "taube hosts connect: no terminal; SSH cannot ask for a passphrase or password.",
    );
  const { status, keyAgent, diagnostic } = await sshConnect(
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
  // Tracing retention redirects OpenSSH's own output, so print what it would
  // have written itself.
  for (const line of diagnostic) console.error(line);
  const check = values["no-check"]
    ? null
    : await hostCheck(name, config, values, {
        requireMaster: true,
        readOnly: true,
      });
  const result: ConnectResult<typeof check> = {
    host: name,
    status,
    persist,
    check,
    keyAgent,
    keySetup: { status: "skipped" },
  };
  printConnect(values.json, result);
  // Only an explicitly requested setup turns a visible transport success
  // into a failing exit status. The adjuncts carry their own rule.
  return values.install &&
    (check?.errorCode || check?.setup.status === "failed")
    ? 1
    : connectExit(result);
}
type Host = Awaited<ReturnType<typeof hostList>>["hosts"][number];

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
async function checkHostCommand(args: string[]) {
  const { name, config } = await hostConfig(
    "check",
    args.filter((arg) => arg !== "--json"),
  );
  const result = await describe(name, config);
  console.log(JSON.stringify(result));
  return result.reachable && result.compatible ? 0 : 1;
}

export async function showHosts(command: string, args: string[]) {
  if (command === "hosts" && args[0] === "check")
    return checkHost(args.slice(1));
  if (command === "hosts" && args[0] === "connect")
    return connectHost(args.slice(1));
  if (command === "hosts" && args[0] === "disconnect")
    return disconnectHost(args.slice(1));
  if (command === "hosts" && args[0] === "check")
    return checkHostCommand(args.slice(1));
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
  if (command === "host-info") return showHostInfo();
  let mode: "active" | "passive" | "connected" = "active";
  if (values.connected) mode = "connected";
  else if (values.passive) mode = "passive";
  const result = await hostList((await readConfig()).hosts ?? {}, mode);
  if (values.json) console.log(JSON.stringify(result));
  else printHosts(result.hosts);
  return 0;
}

export async function showHostInfo() {
  const release = process.env.TAUBE_REPLAY_RELEASE;
  if (release) return reportRouteRelease(release);
  const tracking = process.env.TAUBE_TRACK_SESSIONS;
  console.log(
    JSON.stringify(
      await hostInfo(
        tracking && JSON.parse(tracking),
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
