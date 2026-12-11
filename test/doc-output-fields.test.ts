// Fails when a skill or guide names an output field next to a command that the
// field list of that command lacks. See test/fixtures/output-fields.ts.
import { expect, test } from "bun:test";
import { fieldProblems } from "./fixtures/doc-fields.ts";
import { docFiles } from "./fixtures/doc-scan.ts";
import { type OutputFields, outputFields } from "./fixtures/output-fields.ts";

const table: OutputFields = {
  surfaces: [
    { source: "cli-only", reason: "test", fields: ["launcher.onPath"] },
  ],
  "surfaces --models": [
    {
      source: "cli-only",
      reason: "test",
      fields: ["launcher.onPath", "effortOption"],
    },
  ],
  dispatch: [{ source: "cli-only", reason: "test", fields: ["sessionId"] }],
};
const check = (text: string) =>
  fieldProblems(text, table).map((problem) => problem.message);

test("every output field named in the skills and guides is listed", async () => {
  const problems = (await docFiles()).flatMap((file) =>
    fieldProblems(file.text).map((p) => `${file.path}:${p.message}`),
  );
  expect(problems).toEqual([]);
});

test("every listed field names a command and a source", () => {
  for (const [command, entries] of Object.entries(outputFields)) {
    expect(entries.length, command).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.fields.length, command).toBeGreaterThan(0);
      const why = entry.source === "contract" ? entry.type : entry.reason;
      expect(why.length, command).toBeGreaterThan(0);
    }
  }
});

test("a field the command does not print fails", () => {
  expect(check("`taube dispatch` prints `bogusField`.")).toEqual([
    "1: `bogusField` is not an output field of taube dispatch. Add it to test/fixtures/output-fields.ts.",
  ]);
  expect(check("`taube dispatch` prints `sessionId`.")).toEqual([]);
});

test("a sentence without a command uses the nearest command before it", () => {
  const text = "Run `taube surfaces`. Read `launcher.onPath` and `otherField`.";
  expect(check(text)).toEqual([
    "1: `otherField` is not an output field of taube surfaces. Add it to test/fixtures/output-fields.ts.",
  ]);
  expect(check("Read `otherField`.")).toEqual([]);
  expect(check("Run `taube surfaces`.\n\nRead `otherField`.")).toEqual([]);
});

test("--models selects the models listing of surfaces", () => {
  // The drift of PR 91: the effort claim must name the models listing.
  const withModels =
    "Each `surfaces` entry has `launcher.onPath`. With `--models`, `effortOption` names the setting.";
  expect(check(withModels)).toEqual([]);
  const without = withModels.replace("With `--models`, ", "");
  expect(check(without)).toEqual([
    "1: `effortOption` is not an output field of taube surfaces. Add it to test/fixtures/output-fields.ts.",
  ]);
});

test("plain words, literal values and file names are no field mentions", () => {
  expect(
    check(
      '`taube dispatch` prints `status`, `config.json` and `failure.code: "x"`.',
    ),
  ).toEqual([]);
});

test("a command that is not listed is not checked", () => {
  expect(check("`taube hosts` prints `targetSlots`.")).toEqual([]);
});

test("a nested field matches by its last part", () => {
  const nested: OutputFields = {
    dispatch: [
      { source: "contract", type: "T", fields: ["timing.queueWaitMs"] },
    ],
  };
  expect(fieldProblems("`dispatch` has `queueWaitMs`.", nested)).toEqual([]);
  expect(fieldProblems("`dispatch` has `timing.queueWaitMs`.", nested)).toEqual(
    [],
  );
});
