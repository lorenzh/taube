// The exit-code table of cli.md names every cause in src/shared/exit-codes.ts
// on the row of its code.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { exitCodes } from "../src/shared/exit-codes.ts";

const guide = new URL(
  "../plugins/taube/skills/taube-docs/references/cli.md",
  import.meta.url,
);

// A phrase of the row for each cause. A new cause needs a phrase here, so it
// also needs a place in the guide.
const markers: Record<keyof typeof exitCodes, string> = {
  success: "The command succeeded",
  failure: "Taube rejected the request",
  adapterStoppedEarly: "the adapter stopped early",
  forcedStop: "`sessions send --interrupt` ended in a forced stop",
  invalidWorkflow: "found an invalid workflow",
  stopRequested: "stopped by `sessions stop` or `SIGINT`",
  adapterCancelled: "the adapter cancelled the turn",
  ownerLost: "`owner_lost`",
  interruptTimeout: "`interrupt_timeout`",
};

// Maps the status of each row of the table to the text of the row.
function statusRows(text: string): Map<number, string> {
  const rows = new Map<number, string>();
  let inTable = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("| Status |")) inTable = true;
    else if (inTable && !line.startsWith("|")) break;
    const code = /^\| `(\d+)` \|/.exec(line)?.[1];
    if (inTable && code) rows.set(Number(code), line);
  }
  return rows;
}

export function exitCodeProblems(text: string): string[] {
  const rows = statusRows(text);
  const codes = new Set(Object.values(exitCodes));
  return [
    ...[...codes]
      .filter((code) => !rows.has(code))
      .map((code) => `The exit-code table has no row for ${code}.`),
    ...Object.entries(exitCodes).flatMap(([cause, code]) => {
      const row = rows.get(code);
      const marker = markers[cause as keyof typeof exitCodes];
      return row && !row.includes(marker)
        ? [`Row ${code} lacks "${marker}" for ${cause}.`]
        : [];
    }),
  ];
}

test("the exit-code table names every cause on its row", () => {
  expect(exitCodeProblems(readFileSync(guide, "utf8"))).toEqual([]);
});

test("a cause on the wrong row fails", () => {
  const text = readFileSync(guide, "utf8");
  // The drift of PR 67: the table sent a cancelled turn to the wrong code.
  const moved = text
    .replace("the adapter cancelled the turn on its own, ", "")
    .replace(
      "| `1` | Taube rejected",
      "| `1` | the adapter cancelled the turn. Taube rejected",
    );
  expect(exitCodeProblems(moved)).toEqual([
    'Row 130 lacks "the adapter cancelled the turn" for adapterCancelled.',
  ]);
});

test("a missing row fails", () => {
  const text = readFileSync(guide, "utf8").replace(/^\| `2` \|.*\n/m, "");
  expect(exitCodeProblems(text)).toContain(
    "The exit-code table has no row for 2.",
  );
});

test("each cause keeps the code the guide gives it", () => {
  expect(exitCodes.adapterCancelled).toBe(130);
  expect(exitCodes.adapterStoppedEarly).toBe(1);
  expect(exitCodes.forcedStop).toBe(2);
});
