import { expect, test } from "bun:test";
import { journalSubject } from "../src/caller-permissions.ts";

test("journal keeps literal shell syntax and falls back on incomplete words", () => {
  for (const [command, title] of [
    ["tool '--flag=$(literal)'", "tool '--flag=$(literal)'"],
    ['tool "--to\\ken" literal', 'tool "--to\\ken" literal'],
    ['tool "--to\\\nken" secret', 'tool "--to\\\\u{a}ken" [redacted]'],
    ["tool trailing\\", "Fallback"],
    ["tool `subcommand`", "Fallback"],
    [`tool \${expansion}`, "Fallback"],
  ] as const) {
    expect(
      journalSubject(
        { toolCallId: "id", rawInput: { command } },
        "execute",
        "Fallback",
      ).title,
    ).toBe(title);
  }
});
