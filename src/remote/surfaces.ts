import type { Config, HostConfig } from "../dispatch-defaults.ts";
import { describe } from "../host-status.ts";
import { inspectConnection } from "./control.ts";
import { approvedHost } from "./placement-policy.ts";
import { bindSshHost } from "./ssh-probe.ts";

async function discover(
  name: string,
  host: HostConfig,
  config: Config,
  all: boolean,
) {
  const deadline = Date.now() + 3000;
  const base = {
    name,
    description: host.description ?? null,
    labels: host.labels ?? [],
  };
  try {
    const bound = all
      ? await bindSshHost(host)
      : await approvedHost(name, host, config.hostPolicies);
    const { connection } = await inspectConnection(host);
    if (!bound)
      return {
        ...base,
        connection,
        probeStatus: "skipped",
        errorCode: "connection_required",
        fix: { argv: ["taube", "hosts", "connect", name], runOn: "local" },
        targets: null,
      };
    const { status, errorCode, fix } = await describe(name, bound, undefined, {
      deadline,
    });
    return {
      ...base,
      connection,
      probeStatus: status ? "probed" : "failed",
      errorCode,
      fix,
      targets:
        status?.adapters.map((a) => ({
          host: name,
          id: a.id,
          available: a.available,
          availability: a.availability ?? null,
          authenticated: a.authenticated,
          authState: a.authState ?? "unknown",
          checkedAt: a.checkedAt ?? null,
        })) ?? null,
    };
  } catch {
    return {
      ...base,
      connection: null,
      probeStatus: "failed",
      errorCode: "connection_check_failed",
      fix: null,
      targets: null,
    };
  }
}

export function hostSurfaces(config: Config, all: boolean) {
  const entries = Object.entries(config.hosts ?? {});
  if (entries.length)
    return Promise.all(
      entries.map(([name, host]) => discover(name, host, config, all)),
    );
}
