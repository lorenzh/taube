// Sends only the selected repository operation to the named receiver.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readConfig } from "../dispatch-defaults.ts";
import { taubeHome } from "../home.ts";
import { describe } from "../host-status.ts";
import { isRecord } from "../shared/record.ts";
import { bindSshHost, prepareRelay } from "../ssh.ts";
import { listRepositories } from "../worktrees/repository-inventory.ts";

type Report =
  | { host: string; repositories: Awaited<ReturnType<typeof listRepositories>> }
  | { host: string; errorCode: string };
function print(report: Report, json: boolean) {
  if (json) console.log(JSON.stringify(report));
  else if ("errorCode" in report)
    console.error(`${report.host}: ${report.errorCode}`);
  else {
    console.log(`${report.host}: ${report.repositories.length} repositories`);
    for (const row of report.repositories) {
      console.log(
        [
          row.id,
          row.url ?? row.source,
          `${row.worktreeCount ?? "?"} worktrees`,
          `${row.sizeBytes ?? "?"} bytes`,
          row.errorCode,
        ]
          .filter(Boolean)
          .join("  "),
      );
    }
  }
}
async function forward(host: string, argv: string[], json: boolean) {
  const { hosts = {} } = await readConfig();
  if (!Object.hasOwn(hosts, host)) {
    print({ host, errorCode: "unknown_host" }, json);
    return 1;
  }
  const config = await bindSshHost(hosts[host]);
  const info = await describe(host, config);
  if (!info.status?.repositoryDetails) {
    print({ host, errorCode: info.errorCode ?? "host_too_old" }, json);
    return 1;
  }
  const run = await prepareRelay(config, {
    host,
    argv: ["repositories", ...argv, "--json"],
    env: {},
    format: "json",
    receive: async (value) => {
      if (!isRecord(value) || value.host !== "local")
        throw Error("Invalid repository response");
      print({ ...value, host } as Report, json);
    },
  });
  return run();
}

export async function repositoriesCommand(
  sub: string | undefined,
  args: string[],
) {
  if (sub === "check")
    return (await import("./repository-check.ts")).checkRepository(args);
  if (sub !== "list") throw Error("Expected repositories list");
  const { values } = parseArgs({
    args,
    options: {
      host: { type: "string", default: "local" },
      json: { type: "boolean", default: false },
    },
  });
  const { host, json } = values;
  let exit = 0;
  if (host === "local")
    print({ host, repositories: await listRepositories() }, json);
  else exit = await forward(host, [sub], json);
  // The next active inventory must see the fresh receiver measurement.
  if (!exit)
    await rm(join(taubeHome(), "host-status.json"), { force: true }).catch(
      () => {},
    );
  return exit;
}
