// Explicit, mutating receiver operation. Keep passive inspection read-only.
import { authEvidence, invalidateHostStatus } from "../auth-state.ts";
import type { HostConfig } from "../dispatch-defaults.ts";
import { recordTargetId, targetIdPattern } from "../registry-overlay.ts";
import { isRecord } from "../shared/record.ts";
import { inspectionGeneration } from "./host-check.ts";
import { type LaunchPlan, launchState } from "./launch-state.ts";
import { currentSessionGeneration } from "./mux-probe.ts";
import { productionProbe } from "./probe-route.ts";
import { bindSshHost, quote } from "./ssh-probe.ts";

function readResults(raw: string, count: number) {
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values) || values.length !== count)
    throw new Error("Missing auth results");
  return values.map((value) => {
    if (
      !isRecord(value) ||
      typeof value.id !== "string" ||
      !targetIdPattern.test(value.id)
    )
      throw new Error("Invalid auth response");
    const result = authEvidence(value);
    if (!result.checkedAt) throw new Error("Invalid auth observation");
    return { id: value.id, ...result };
  });
}

export async function remoteAuth(
  host: string,
  config: HostConfig,
  targets: string[],
  expected?: LaunchPlan,
) {
  // The registry and its short spelling share one dispatch/cache identity.
  const ids = [
    ...new Map(targets.map((id) => [recordTargetId(id), id])).values(),
  ];
  if (!ids.length) return [];
  if (!ids.every((id) => targetIdPattern.test(id)))
    throw new Error("Invalid auth target");
  const deadline = Date.now() + 35_000;
  const state = await launchState(host, config);
  const plan = expected ?? state.plan;
  if (state.seen && !plan)
    throw new Error(
      `Run taube hosts check ${host} before checking authentication.`,
    );
  const selected = await currentSessionGeneration(config);
  const generation = plan
    ? await inspectionGeneration(host, config, plan, {
        stored: state.generation,
        requested: state.generation ?? selected ?? undefined,
      })
    : selected;
  const argv = [
    ...(plan?.command ?? config.command ?? ["taube"]),
    "_refresh-auth-v1",
    ...ids,
  ];
  const command =
    (plan ? `PATH=${quote(plan.loginPath)} ` : "") + argv.map(quote).join(" ");
  const bound = generation ? config : await bindSshHost(config);
  try {
    const reply = await productionProbe(
      { host, config: bound, generation, deadline },
      command,
    );
    if (reply.code !== 0 || reply.timedOut || reply.overflow)
      throw new Error(
        "Remote authentication check failed. Verify the receiver version.",
      );
    return readResults(reply.stdout, ids.length);
  } finally {
    await invalidateHostStatus();
  }
}
