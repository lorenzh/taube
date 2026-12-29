// Relays one repositories command to a named host and hands the receiver's
// JSON report back under that host's name.
import { readConfig } from "../dispatch-defaults.ts";
import { describe } from "../host-status.ts";
import { isRecord } from "../shared/record.ts";
import { bindSshHost, prepareRelay } from "../ssh.ts";

type HostInfo = Awaited<ReturnType<typeof describe>>;

type RepositoryRelay = {
  capability: "repositoryCheck" | "repositoryDetails";
  argv: string[];
  invalid: string;
  print: (report: Record<string, unknown>) => void;
  // Extra fields for the report of a host that lacks the capability.
  unsupported?: (info: HostInfo) => Record<string, unknown>;
  // Extra fields for the receiver's report.
  decorate?: (value: Record<string, unknown>) => Record<string, unknown>;
};

export async function relayRepository(host: string, relay: RepositoryRelay) {
  const { hosts = {} } = await readConfig();
  if (!Object.hasOwn(hosts, host)) {
    relay.print({ host, errorCode: "unknown_host" });
    return 1;
  }
  const config = await bindSshHost(hosts[host]);
  const info = await describe(host, config);
  if (!info.status?.[relay.capability]) {
    relay.print({
      host,
      errorCode: info.errorCode ?? "host_too_old",
      ...relay.unsupported?.(info),
    });
    return 1;
  }
  const run = await prepareRelay(config, {
    host,
    argv: ["repositories", ...relay.argv, "--json"],
    env: {},
    format: "json",
    receive: async (value) => {
      if (!isRecord(value) || value.host !== "local")
        throw new Error(relay.invalid);
      relay.print({ ...value, host, ...relay.decorate?.(value) });
    },
  });
  return run();
}
