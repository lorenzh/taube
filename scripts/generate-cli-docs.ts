// Writes the dispatch option table of cli.md from src/commands/dispatch-options.ts.
// Run it with `bun run docs:generate` after a change to a dispatch flag. The
// test test/commands/dispatch-options.test.ts fails while the guide is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { dispatchOptionRows } from "../src/commands/dispatch-options.ts";

export const cliGuide = new URL(
  "../plugins/taube/skills/taube-docs/references/cli.md",
  import.meta.url,
);
const start = "<!-- generated:dispatch-options -->";
const end = "<!-- /generated:dispatch-options -->";

// The Markdown table, one line per row, without a trailing newline.
export function renderDispatchOptions(): string {
  return [
    "| Option | Default | What it sets |",
    "| --- | --- | --- |",
    ...dispatchOptionRows.map(
      (row) => `| ${row.option} | ${row.default} | ${row.doc} |`,
    ),
  ].join("\n");
}

// Replaces the text between the markers and keeps everything else.
export function withGeneratedTable(guide: string): string {
  const from = guide.indexOf(start);
  const to = guide.indexOf(end);
  if (from < 0 || to < from)
    throw new Error(`cli.md needs the markers ${start} and ${end}.`);
  return `${guide.slice(0, from + start.length)}\n\n${renderDispatchOptions()}\n\n${guide.slice(to)}`;
}

if (import.meta.main) {
  const current = readFileSync(cliGuide, "utf8");
  const updated = withGeneratedTable(current);
  if (process.argv.includes("--check")) {
    if (updated !== current) {
      console.error("cli.md is stale. Run `bun run docs:generate`.");
      process.exitCode = 1;
    }
  } else if (updated !== current) {
    writeFileSync(cliGuide, updated);
  }
}
