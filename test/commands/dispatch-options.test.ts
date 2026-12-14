// Keeps the dispatch option table of cli.md, the dispatch help and the rows of
// src/commands/dispatch-options.ts in step.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  cliGuide,
  renderDispatchOptions,
  withGeneratedTable,
} from "../../scripts/generate-cli-docs.ts";
import { commandHelp } from "../../src/cli.ts";
import {
  dispatchOptionRows,
  flagHelp,
} from "../../src/commands/dispatch-options.ts";

test("every dispatch flag has a row and every row names a flag", () => {
  const rowFlags: string[] = dispatchOptionRows.flatMap((row) => row.flags);
  expect(new Set(rowFlags).size).toBe(rowFlags.length);
  const dispatchFlags: string[] = commandHelp.dispatch.flags;
  expect(dispatchFlags.filter((flag) => !rowFlags.includes(flag))).toEqual([]);
  expect(rowFlags.filter((flag) => !dispatchFlags.includes(flag))).toEqual([]);
  expect(rowFlags.filter((flag) => !Object.hasOwn(flagHelp, flag))).toEqual([]);
});

test("a row shows the flags it describes", () => {
  const missing = dispatchOptionRows.flatMap((row) =>
    row.flags
      .filter((flag) => !row.option.includes(`--${flag}`))
      .map((flag) => `${row.option} lacks --${flag}`),
  );
  expect(missing).toEqual([]);
});

test("the dispatch help prints the line of each flag", () => {
  for (const flag of commandHelp.dispatch.flags)
    expect(flagHelp[flag]).toMatch(new RegExp(`--${flag}\\b`));
});

test("the dispatch option table of cli.md is current", () => {
  const guide = readFileSync(cliGuide, "utf8");
  // Run `bun run docs:generate` when this fails.
  expect(
    withGeneratedTable(guide) === guide,
    "cli.md is stale. Run `bun run docs:generate`.",
  ).toBe(true);
  expect(guide).toContain(renderDispatchOptions());
});

test("a changed row makes the generated block stale", () => {
  const guide = readFileSync(cliGuide, "utf8");
  const first = dispatchOptionRows[0].doc;
  expect(guide.replace(first, `${first} Extra.`)).not.toBe(
    withGeneratedTable(guide.replace(first, `${first} Extra.`)),
  );
});

test("the generated block needs both markers", () => {
  expect(() => withGeneratedTable("# No markers")).toThrow(
    "cli.md needs the markers",
  );
});

test("the dispatch skill exposes every advertised dispatch option", async () => {
  const skill = await Bun.file(
    new URL(
      "../../plugins/taube/skills/taube-dispatch/SKILL.md",
      import.meta.url,
    ),
  ).text();
  const overview =
    skill.split("## Choose a dispatch")[1]?.split("\n## ")[0] ?? "";
  const documented = new Set(overview.match(/--[a-z][a-z-]*/g));
  const options = dispatchOptionRows.flatMap(
    (row) => row.option.match(/--[a-z][a-z-]*/g) ?? [],
  );
  expect(options.filter((flag) => !documented.has(flag))).toEqual([]);
});
