// Fails when a skill, the README or a user guide names a flag that the
// command next to it does not accept. See docs/development/README.md.
import { expect, test } from "bun:test";
import { otherToolFlags } from "./fixtures/doc-flag-allowlist.ts";
import { flagProblems } from "./fixtures/doc-flags.ts";
import { docFiles } from "./fixtures/doc-scan.ts";

const check = (text: string) =>
  flagProblems({ path: "guide.md", text }, {}).map((p) => p.message);

test("every flag in the skills, README and guides exists", async () => {
  const files = await docFiles();
  const problems = files.flatMap((file) =>
    flagProblems(file, otherToolFlags[file.path] ?? {}).map((p) => p.message),
  );
  expect(problems).toEqual([]);
});

test("every allowlisted flag is still used", async () => {
  const files = await docFiles();
  const stale = files.flatMap((file) => {
    const other = otherToolFlags[file.path] ?? {};
    const used = new Set<string>();
    flagProblems(file, other, used);
    return Object.keys(other)
      .filter((flag) => !used.has(flag))
      .map((flag) => `${file.path}: ${flag} is allowlisted but not used.`);
  });
  const known = new Set(files.map((file) => file.path));
  const missing = Object.keys(otherToolFlags).filter(
    (path) => !known.has(path),
  );
  expect([...stale, ...missing]).toEqual([]);
});

test("a flag the command does not accept fails with file, line and flag", () => {
  expect(check("Intro\n\nRun `taube surfaces --prompt X`.")).toEqual([
    "guide.md:3: --prompt is not accepted by taube surfaces.",
  ]);
  expect(check("```sh\ntaube sessions wait --detach\n```")).toEqual([
    "guide.md:2: --detach is not accepted by taube sessions wait.",
  ]);
  expect(check("`npx @losoft/taube@latest dispatch codex --bogus`")).toEqual([
    "guide.md:1: --bogus is not accepted by taube dispatch.",
  ]);
});

test("a flag in prose must exist on some command", () => {
  expect(check("Pass --bogus to nothing.")).toEqual([
    "guide.md:1: --bogus is not accepted by any taube command.",
  ]);
  expect(check("Pass --detach or `--model ID` or -h.")).toEqual([]);
});

test("a command resolves to its longest help key", () => {
  expect(check("`taube sessions --status running`")).toEqual([]);
  expect(check("`taube sessions --argv`")).toEqual([
    "guide.md:1: --argv is not accepted by taube sessions list.",
  ]);
  expect(check("`taube sessions wait ID --exact-turn 2 --any`")).toEqual([]);
  expect(
    check("`taube --version` and `taube --help` and `taube --print-home`"),
  ).toEqual([]);
  expect(check("`taube dispatch codex --host box --repo U --ref R`")).toEqual(
    [],
  );
});

test("a flag after the next mention belongs to that mention", () => {
  expect(
    check("`taube dispatch X --model M && taube surfaces --model M`"),
  ).toEqual(["guide.md:1: --model is not accepted by taube surfaces."]);
});

test("flags before a mention, after --argv and after a bare -- are not the command's", () => {
  expect(check("`npx --yes @losoft/taube dispatch X`")).toEqual([
    "guide.md:1: --yes is not accepted by any taube command.",
  ]);
  expect(check("`taube registry add id --argv node --foo -- --bar`")).toEqual(
    [],
  );
  expect(check("`taube dispatch X -- --bar`")).toEqual([]);
});

test("names that only contain taube are no mention", () => {
  expect(
    check("`taube-monitor --demo` and `@losoft/taube/contract --x`"),
  ).toEqual([
    "guide.md:1: --demo is not accepted by any taube command.",
    "guide.md:1: --x is not accepted by any taube command.",
  ]);
});

test("a flag the other tool owns passes through the allowlist", () => {
  const used = new Set<string>();
  const text = "`npx --yes @losoft/taube dispatch X`";
  expect(
    flagProblems({ path: "g.md", text }, { "--yes": "npx" }, used),
  ).toEqual([]);
  expect([...used]).toEqual(["--yes"]);
});
