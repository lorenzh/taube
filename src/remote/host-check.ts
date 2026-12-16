// Validates a launch environment and publishes it only for the current check.
import {
  type HostConfig,
  managedHostVersion,
  readConfig,
} from "../dispatch-defaults.ts";
import { configIdentity, inspectConnection } from "./control.ts";
import { environmentCommand, readFrame } from "./environment-probe.ts";
import { parseHostInfo } from "./host-info-reader.ts";
import { inspectionIdentity } from "./inspection.ts";
import {
  beginCheck,
  type LaunchPlan,
  type LaunchSource,
  launchState,
} from "./launch-state.ts";
import { admissionError, productionProbe } from "./probe-route.ts";
import { type ProbeErrorCode, SshProbeError } from "./ssh-probe.ts";

const environmentErrors = new Set([
  "remote_command_failed",
  "taube_missing",
  "taube_failed",
  "inspection_unsupported",
  "invalid_host_info",
  "node_missing",
  "node_too_old",
  "unsupported_remote_platform",
]);

type Connection = Awaited<ReturnType<typeof inspectConnection>>;
export type MissingEnvironment = {
  home: string;
  loginPath: string;
  nodePath: string;
  npmPath: string;
  supportedNode: boolean;
};

type Finding = {
  errorCode: ProbeErrorCode | null;
  platform: string | null;
  node: string | null;
  protocolVersion: number | null;
  version: string | null;
  plan?: LaunchPlan;
  raw?: string;
  reportedVersion?: string | null;
  readOnly?: boolean;
  missing?: MissingEnvironment;
};
const finding = (errorCode: ProbeErrorCode | null): Finding => ({
  errorCode,
  platform: null,
  node: null,
  protocolVersion: null,
  version: null,
});
function invalidFrame(): never {
  throw new SshProbeError(
    "Invalid environment probe reply",
    "invalid_host_info",
  );
}

function protocolFinding(
  platform: string,
  node: string,
  version: string,
  raw: string,
): Finding {
  const outcome: Finding = {
    ...finding(null),
    platform,
    node: node.trim(),
    version: version.trim(),
  };
  try {
    const info = parseHostInfo(raw);
    outcome.protocolVersion = info.protocolVersion;
    outcome.reportedVersion = info.taubeVersion ?? null;
  } catch {
    return { ...outcome, errorCode: "invalid_host_info" };
  }
  if (outcome.protocolVersion !== 1)
    return { ...outcome, errorCode: "incompatible_protocol" };
  if (!/^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(outcome.version ?? ""))
    return { ...outcome, errorCode: "invalid_host_info" };
  return outcome;
}

function missingFinding(fields: string[]): Finding {
  const [, platform, node, home, loginPath, nodePath, npmPath, supported] =
    fields;
  if (
    !home.startsWith("/") ||
    (nodePath && !nodePath.startsWith("/")) ||
    (npmPath && !npmPath.startsWith("/")) ||
    !["yes", "no"].includes(supported)
  )
    invalidFrame();
  return {
    ...finding("taube_missing"),
    platform,
    node: node.trim() || null,
    missing: {
      home,
      loginPath,
      nodePath,
      npmPath,
      supportedNode: supported === "yes",
    },
  };
}

function validateReply(config: HostConfig, fields: string[]): Finding {
  const [status, platform] = fields;
  if (status === "invalid_candidate" && fields.length === 5) {
    const outcome = protocolFinding(platform, fields[2], fields[3], fields[4]);
    return { ...outcome, errorCode: outcome.errorCode ?? "invalid_host_info" };
  }
  if (status === "taube_missing" && fields.length === 8 && !config.command)
    return missingFinding(fields);
  if (status !== "ready") {
    if (!environmentErrors.has(status) || fields.length > 3) invalidFrame();
    return {
      ...finding(status as ProbeErrorCode),
      platform: platform || null,
      node: fields[2]?.trim() || null,
    };
  }
  const [, , loginPath, node, npm, source, version, raw, inspect, ...command] =
    fields;
  if (
    !node ||
    !version ||
    !raw ||
    !["yes", "no"].includes(npm) ||
    !["host-info", "_inspect-host-v1"].includes(inspect) ||
    !command[0]?.startsWith("/") ||
    !/^(configured|versioned|login-path)$/.test(source)
  )
    invalidFrame();
  const outcome = protocolFinding(platform, node, version, raw);
  if (outcome.errorCode) return outcome;
  return {
    ...outcome,
    raw,
    readOnly: inspect === "_inspect-host-v1",
    plan: {
      schemaVersion: 1,
      ssh: config.ssh,
      configHash: configIdentity(config),
      checkedAt: new Date().toISOString(),
      platform,
      loginPath,
      node: node.trim(),
      command,
      source: source as LaunchSource,
      taubeVersion: version.trim(),
    },
  };
}

type Options = {
  implicit?: boolean;
  requireMaster?: boolean;
  deadline?: number;
  probe?: typeof productionProbe;
  connection?: typeof inspectConnection;
  tracking?: string[];
  setupRecheck?: { generation: string | null; published?: string };
};

async function runProbe(
  route: Parameters<typeof productionProbe>[0],
  config: HostConfig,
  opts: Options,
): Promise<Finding> {
  try {
    const { frame, command } = environmentCommand(
      config,
      !!opts.implicit || !!opts.setupRecheck,
      await inspectionIdentity(),
      opts.tracking,
    );
    const reply = await (opts.probe ?? productionProbe)(route, command);
    return validateReply(config, readFrame(reply, frame));
  } catch (error) {
    return finding(
      error instanceof SshProbeError ? error.errorCode : "unreachable",
    );
  }
}

async function currentContext(
  host: string,
  config: HostConfig,
  before: Connection,
  connection: typeof inspectConnection,
) {
  const current = (await readConfig()).hosts?.[host];
  if (!current || configIdentity(current) !== configIdentity(config))
    return "check_superseded";
  const observed = await connection(current);
  return observed.masterGeneration === before.masterGeneration &&
    observed.connectionErrorCode === before.connectionErrorCode
    ? null
    : "connection_lost";
}

export async function checkEnvironment(
  host: string,
  config: HostConfig,
  opts: Options = {},
) {
  const deadline = Math.min(Date.now() + 5000, opts.deadline ?? Infinity);
  const inspect = opts.connection ?? inspectConnection;
  const connection: Connection = await inspect(config);
  const generation = connection.masterGeneration;
  try {
    const prior = await launchState(host, config);
    const commit = await beginCheck(host, {
      deadline,
      implicit: !!opts.implicit,
      generation,
      config,
    });
    if (typeof commit === "string")
      return { connection, result: finding(commit) };
    const checked = await checkRoute(
      { host, config, generation, deadline },
      opts,
      prior.generation,
      connection,
    );
    const published = opts.setupRecheck?.published;
    const outcome = published ? confirmPublished(checked, published) : checked;
    const errorCode = await commit(async () => {
      if (!outcome.plan) return outcome.errorCode ?? "invalid_host_info";
      if (Date.now() >= deadline) return "timeout";
      return (
        (await currentContext(host, config, connection, inspect)) ??
        (Date.now() < deadline
          ? { plan: outcome.plan, readOnly: !!outcome.readOnly }
          : "timeout")
      );
    });
    return {
      connection,
      result:
        errorCode === null
          ? outcome
          : {
              ...outcome,
              plan: undefined,
              raw: undefined,
              errorCode: (errorCode ?? "launch_state_failed") as ProbeErrorCode,
            },
    };
  } catch {
    return { connection, result: finding("launch_state_failed") };
  }
}

function confirmPublished(checked: Finding, launcher: string): Finding {
  if (
    !checked.plan ||
    (checked.readOnly &&
      checked.plan.source === "versioned" &&
      checked.plan.command.length === 1 &&
      checked.plan.command[0] === launcher &&
      checked.plan.taubeVersion === managedHostVersion &&
      checked.reportedVersion === managedHostVersion)
  )
    return checked;
  return { ...checked, plan: undefined, errorCode: "taube_failed" };
}

function checkRoute(
  route: Parameters<typeof productionProbe>[0],
  opts: Options,
  previous: string | null,
  connection: Connection,
) {
  if (
    (opts.setupRecheck && opts.setupRecheck.generation !== route.generation) ||
    (opts.requireMaster &&
      (!route.generation || connection.connectionErrorCode)) ||
    connection.connectionErrorCode === "connection_check_failed" ||
    (previous &&
      (!route.generation || (opts.implicit && previous !== route.generation)))
  )
    return finding("connection_lost");
  return runProbe(route, route.config, opts);
}

export async function launchFor(
  host: string,
  config: HostConfig,
  deadline: number,
) {
  const state = await launchState(host, config);
  if (!state.seen) return null;
  if (state.plan) {
    await requireBatchLaunch(host, config, state.generation, state.plan);
    return state.plan;
  }
  const { result } = await checkEnvironment(host, config, {
    implicit: true,
    deadline,
  });
  if (result.plan) {
    await requireBatchLaunch(
      host,
      config,
      (await launchState(host, config)).generation,
      result.plan,
    );
    return result.plan;
  }
  const code = result.errorCode ?? "launch_state_failed";
  throw new SshProbeError(code, code);
}

export async function requireBatchLaunch(
  host: string,
  config: HostConfig,
  generation: string | null,
  expected: LaunchPlan,
) {
  const current = (await readConfig()).hosts?.[host];
  if (!current || configIdentity(current) !== configIdentity(config))
    throw new SshProbeError("Host configuration changed", "check_superseded");
  const connection = await inspectConnection(config);
  if (generation && generation !== connection.masterGeneration)
    throw admissionError(host, true);
  if (connection.masterGeneration) throw admissionError(host, false);
  if (connection.connectionErrorCode === "connection_check_failed")
    throw new SshProbeError("connection_lost", "connection_lost");
  const latest = await launchState(host, config);
  if (
    latest.generation !== generation ||
    JSON.stringify(latest.plan) !== JSON.stringify(expected)
  )
    throw new SshProbeError("Host plan changed", "check_superseded");
}
