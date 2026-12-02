import { expect, test } from "bun:test";
import type { Rung } from "../src/auto/config.ts";
import type { Profile } from "../src/auto/profile.ts";
import {
  filterRungs,
  SELECTION_RULE_VERSION,
  selectRung,
} from "../src/auto/select.ts";

const ladder: Rung[] = ["grok", "claude", "codex"].map((target, i) => ({
  target: target as Rung["target"],
  id: String(i),
  model: "m",
  effort: null,
}));
const start = { easy: "0", medium: "1", hard: "2" };
const profile: Profile = {
  kind: "change",
  difficulty: "medium",
  confidence: 1,
  failure_cost: "low",
  failure_reason: "none",
  task_type: "code.feature",
  needs: { write: false, shell: false, web: false },
  acceptance_criteria: [],
};
const ok = {
  discovery: {
    source: "path" as const,
    modelIds: ["m", "unknown", "high"],
    efforts: { m: [], unknown: null, high: ["high"] },
  },
};
const inventory = { codex: ok, claude: ok, grok: ok };
const unchecked = { authenticated: false, checkedAt: null };
const auth = { codex: unchecked, grok: unchecked, claude: unchecked };
test("pre-profile reasons follow flag, authentication, inventory order and list every rung", () => {
  const failed = { ...ok, reason: "inventory_unavailable" as const };
  expect(() =>
    filterRungs(
      ladder,
      { target: "claude", model: "other", effort: "high" },
      { ...auth, codex: { authenticated: false, checkedAt: "yesterday" } },
      { codex: failed, claude: failed, grok: failed },
    ),
  ).toThrow(
    /0.*excluded_by_flag.*inventory_unavailable[\s\S]*1.*excluded_by_flag.*inventory_unavailable[\s\S]*2.*excluded_by_flag.*not_authenticated.*inventory_unavailable/,
  );
});
test("partial efforts keep siblings eligible and failed targets drop previously read efforts", () => {
  const rows = filterRungs(
    [
      ...ladder,
      { ...ladder[2], id: "unknown", model: "unknown" },
      { ...ladder[2], id: "absent", model: "absent" },
      { ...ladder[2], id: "null", model: "high" },
      { ...ladder[2], id: "low", model: "high", effort: "low" },
    ],
    {},
    auth,
    { ...inventory, grok: { ...ok, reason: "inventory_unavailable" } },
  );
  expect(rows.map((row) => row.reasons)).toEqual([
    ["inventory_unavailable"],
    [],
    [],
    ["effort_unknown"],
    ["not_advertised"],
    ["not_advertised"],
    ["not_advertised"],
  ]);
});
test("each fixed flag and accept-edits restrict eligibility independently", () => {
  for (const flags of [
    { target: "codex" as const },
    { model: "m" },
    { effort: "high" },
    { acceptEdits: true },
  ]) {
    const rows = filterRungs(
      [
        { ...ladder[0], model: "high", effort: "high" },
        ladder[1],
        { ...ladder[2], model: "high", effort: "high" },
      ],
      flags,
      auth,
      inventory,
    );
    expect(rows.filter((x) => !x.reasons.length).map((x) => x.rung.id)).toEqual(
      flags.target ? ["2"] : flags.effort ? ["0", "2"] : ["1"],
    );
  }
});
test("post-profile write failures list every rung and keep earlier reasons", () => {
  const flags = { target: "grok" as const };
  const rows = filterRungs(ladder, flags, auth, inventory);
  expect(() =>
    selectRung(
      rows,
      start,
      { ...profile, needs: { ...profile.needs, write: true } },
      flags,
    ),
  ).toThrow(
    /0.*write_unavailable[\s\S]*1.*excluded_by_flag.*write_unavailable[\s\S]*2.*excluded_by_flag/,
  );
  const edit = { acceptEdits: true };
  expect(
    selectRung(
      filterRungs(ladder, edit, auth, inventory),
      start,
      { ...profile, needs: { ...profile.needs, write: true } },
      edit,
    ).rung.id,
  ).toBe("1");
});
test("selection applies critical, start, upward and downward substitution deterministically", () => {
  const rows = filterRungs(ladder, {}, auth, inventory);
  const run = (input: typeof rows, p: Profile) =>
    selectRung(input, start, p, {});
  expect(SELECTION_RULE_VERSION).toBeTruthy();
  expect(run(rows, profile)).toMatchObject({
    rung: ladder[1],
    strategy: "start",
  });
  expect(run(rows, { ...profile, confidence: 0.1 })).toMatchObject({
    rung: ladder[2],
    strategy: "start",
  });
  expect(run(rows, { ...profile, failure_cost: "high" })).toMatchObject({
    rung: ladder[2],
    strategy: "critical",
  });
  const higher = filterRungs(ladder, { target: "codex" }, auth, inventory);
  const lower = filterRungs(ladder, { target: "grok" }, auth, inventory);
  expect(run(higher, profile)).toMatchObject({
    rung: ladder[2],
    strategy: "start_substituted",
  });
  expect(run(lower, profile)).toMatchObject({
    rung: ladder[0],
    strategy: "start_substituted",
  });
  expect(
    run(rows, {
      ...profile,
      failure_reason: "security",
      task_type: "ops",
      needs: { ...profile.needs, shell: true, web: true },
    }),
  ).toEqual(run(rows, profile));
});

test("auto values leave that axis free", () => {
  expect(
    filterRungs(
      ladder,
      { target: "auto", model: "auto", effort: "auto" },
      auth,
      inventory,
    ),
  ).toEqual(filterRungs(ladder, {}, auth, inventory));
});
