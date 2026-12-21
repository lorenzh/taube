// Approve once per invocation and keep the same bound transport for probing,
// replay negotiation and dispatch. A key held by an agent is not consent.
import type { Config, HostConfig } from "../dispatch-defaults.ts";
import { fixSuffix } from "../shared/host-fix.ts";
import { inspectConnection } from "./control.ts";
import { bindSshHost, type SshHostConfig } from "./ssh-probe.ts";

export function allowsFreshConnection(
  name: string,
  policies?: Config["hostPolicies"],
) {
  return policies?.[name]?.autoConnect === true;
}

export async function approvedHost(
  name: string,
  config: HostConfig,
  policies?: Config["hostPolicies"],
) {
  const bound = await bindSshHost(config);
  if (allowsFreshConnection(name, policies)) return bound;
  if (!bound.master) return;
  return matchesConnection(bound, await inspectConnection(config))
    ? bound
    : undefined;
}

export function matchesConnection(
  bound: SshHostConfig,
  connection: Awaited<ReturnType<typeof inspectConnection>>,
) {
  if (!bound.master) return false;
  if (connection.connection !== "open" || !connection.masterGeneration)
    return false;
  try {
    return (
      JSON.parse(bound.master.raw)?.generation === connection.masterGeneration
    );
  } catch {
    // A replaced or malformed approval cannot authorize this binding.
    return false;
    return;
  }
}

export type Rejection = {
  name: string;
  reason: string;
  fix: Parameters<typeof fixSuffix>[0];
};

export function connectionRequired(name: string): Rejection {
  return {
    name,
    reason: "connection_required",
    fix: {
      argv: [
        "taube",
        "config",
        "set",
        `hostPolicies.${name}.autoConnect`,
        "true",
      ],
      runOn: "local",
    },
  };
}

export class NoEligibleHost extends Error {
  readonly hosts: Rejection[];
  constructor(hosts: Rejection[]) {
    super(
      [
        "No eligible host.",
        ...hosts.map(
          ({ name, reason, fix }) =>
            `${name}: ${reason}${fixSuffix(fix, name)}`,
        ),
      ].join("\n"),
    );
    this.hosts = hosts;
  }
}

export async function placementHosts(config: Config, labels: string[]) {
  const entries = await Promise.all(
    Object.entries(config.hosts ?? {}).map(async ([name, host]) => {
      if (!labels.every((label) => host.labels?.includes(label)))
        return {
          name,
          reason: "label_mismatch",
          fix: { message: "Check the requested host labels.", command: null },
        };
      const bound = await approvedHost(name, host, config.hostPolicies);
      return bound ? { name, bound } : connectionRequired(name);
    }),
  );
  const hosts: Record<string, SshHostConfig> = Object.create(null);
  const excluded: Rejection[] = [];
  for (const entry of entries) {
    if ("bound" in entry) hosts[entry.name] = entry.bound;
    else excluded.push(entry);
  }
  return { hosts, excluded };
}
