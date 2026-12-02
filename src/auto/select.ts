import type { readAuth } from "../auth-state.ts";
import type { AutoConfig, Rung } from "./config.ts";
import type { Inventory } from "./inventory.ts";
import { effectiveDifficulty, type Profile } from "./profile.ts";

export const SELECTION_RULE_VERSION = 1;
type Flags = {
  target?: Rung["target"] | "auto";
  model?: string;
  effort?: string;
  acceptEdits?: boolean;
};
type ByTarget<T> = Partial<Record<Rung["target"], T>>;
type Reason =
  | "excluded_by_flag"
  | "not_authenticated"
  | "inventory_unavailable"
  | "effort_unknown"
  | "not_advertised"
  | "write_unavailable";
type Row = { rung: Rung; reasons: Reason[] };

function requireEligible(rows: Row[]) {
  if (!rows.some((row) => !row.reasons.length))
    throw new Error(
      "No eligible rung. " +
        rows
          .map(({ rung, reasons }) => `${rung.id}: ${reasons.join(", ")}`)
          .join("\n"),
    );
  return rows;
}
function inventoryReason(
  rung: Rung,
  inventory?: Inventory,
): Reason | undefined {
  if (!inventory || inventory.reason || !inventory.discovery.modelIds)
    return "inventory_unavailable";
  const { modelIds, efforts } = inventory.discovery;
  if (!modelIds.includes(rung.model)) return "not_advertised";
  const levels = Object.hasOwn(efforts, rung.model)
    ? efforts[rung.model]
    : null;
  if (!levels) return "effort_unknown";
  if (
    rung.effort === null ? levels.length !== 0 : !levels.includes(rung.effort)
  )
    return "not_advertised";
}
function excludes(fixed: string | undefined, value: string | null) {
  return fixed !== undefined && fixed !== "auto" && fixed !== value;
}
export function filterRungs(
  ladder: Rung[],
  flags: Flags,
  auth: ByTarget<Awaited<ReturnType<typeof readAuth>>>,
  inventories: ByTarget<Inventory>,
) {
  return requireEligible(
    ladder.map((rung) => {
      const reasons: Reason[] = [];
      if (
        excludes(flags.target, rung.target) ||
        excludes(flags.model, rung.model) ||
        excludes(flags.effort, rung.effort) ||
        (flags.acceptEdits && rung.target !== "claude")
      )
        reasons.push("excluded_by_flag");
      const state = auth[rung.target];
      if (state?.authenticated === false && state.checkedAt !== null)
        reasons.push("not_authenticated");
      const reason = inventoryReason(rung, inventories[rung.target]);
      if (reason) reasons.push(reason);
      return { rung, reasons };
    }),
  );
}
export function selectRung(
  rows: Row[],
  start: AutoConfig["start"],
  profile: Profile,
  flags: Flags,
) {
  const candidates = requireEligible(
    rows.map(({ rung, reasons }) => {
      const canWrite =
        rung.target === "codex" ||
        (rung.target === "claude" && flags.acceptEdits);
      return {
        rung,
        reasons:
          profile.needs.write && !canWrite
            ? [...reasons, "write_unavailable" as const]
            : reasons,
      };
    }),
  );
  const eligible = candidates.filter((row) => !row.reasons.length);
  const highest = eligible[eligible.length - 1].rung;
  if (profile.failure_cost === "high")
    return { rung: highest, strategy: "critical" as const };
  const id = start[effectiveDifficulty(profile)];
  const index = candidates.findIndex((row) => row.rung.id === id);
  if (index < 0) throw new Error("Invalid start rung.");
  const chosen =
    candidates.slice(index).find((row) => !row.reasons.length)?.rung ?? highest;
  return {
    rung: chosen,
    strategy:
      chosen.id === id ? ("start" as const) : ("start_substituted" as const),
  };
}
