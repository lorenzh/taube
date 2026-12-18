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

test("the dispatch skill keys host key guidance on errorCode", async () => {
  const skill = await Bun.file(
    new URL(
      "../../plugins/taube/skills/taube-dispatch/SKILL.md",
      import.meta.url,
    ),
  ).text();
  // The legacy `error` string stays `host_key_unknown` for every host key
  // failure, so connect must never be suggested from it.
  expect(skill).toContain(
    "Branch on a host's `errorCode`, not on the legacy `error` string",
  );
  expect(skill).toContain(
    "Never suggest `taube hosts connect` for `host_key_changed` or `host_key_verification_failed`",
  );
});

const remoteNotice =
  "> **Experimental** — Remote-host flags, JSON fields and configuration keys may change without a major version. For unattended use, authenticate with an SSH key loaded into an agent. For interactive authentication, run `taube hosts connect NAME` in a terminal.";
const remoteGuide = new URL("remote-hosts.md", cliGuide);
const remoteMarker = "[**Experimental**](remote-hosts.md#remote-hosts)";

test("the CLI reference marks remote commands and options and shares the guide notice", () => {
  const guide = readFileSync(cliGuide, "utf8");
  expect(guide.split("## Remote hosts\n")[1]?.trimStart()).toStartWith(
    remoteNotice,
  );
  expect(readFileSync(remoteGuide, "utf8")).toStartWith(
    `# Remote hosts\n\n${remoteNotice}`,
  );
  for (const entry of [
    "taube hosts [--passive] [--connected] [--json]",
    "taube hosts check NAME",
    "taube hosts connect NAME",
    "taube hosts disconnect NAME",
    "taube host-info [--json]",
    "--host NAME",
    "--host-label LABEL",
    "--host-wait-ms MS",
    "--repo URL --ref REF",
  ]) {
    const row = guide
      .split("\n")
      .find((line) => line.startsWith("|") && line.includes(`\`${entry}`));
    expect(row, entry).toContain(remoteMarker);
  }
});

test.each([
  "installation.md",
  "resume.md",
  "discovery-notes.md",
  "concepts.md",
  "configuration.md",
  "getting-started.md",
  "troubleshooting.md",
])("%s links its Experimental marker to the remote-host notice", (name) => {
  expect(readFileSync(new URL(name, cliGuide), "utf8")).toContain(remoteMarker);
});

test.each([
  "taube-dispatch",
  "taube-orchestrating",
  "taube-cross-family-review",
  "taube-docs",
])(
  "%s requires explicit remote execution and keeps follow-ups on the receipt host",
  (name) => {
    const skills = new URL("../../", cliGuide);
    const skill = readFileSync(new URL(`${name}/SKILL.md`, skills), "utf8");
    const link =
      name === "taube-docs" ? "references/" : "../taube-docs/references/";
    expect(skill).toContain(
      `[**Experimental**](${link}remote-hosts.md#remote-hosts)`,
    );
    expect(skill).toContain("only when the user explicitly requests it");
    expect(skill).toContain(
      "Report failures as failures of the experimental remote-host feature.",
    );
    expect(skill).toContain(
      "Use the receipt’s `host` for subsequent operations",
    );
  },
);

test("the README links its Experimental marker to the remote-host notice", () => {
  const readme = readFileSync(
    new URL("../../README.md", import.meta.url),
    "utf8",
  );
  expect(readme).toContain(
    "[**Experimental**](plugins/taube/skills/taube-docs/references/remote-hosts.md#remote-hosts)",
  );
});
