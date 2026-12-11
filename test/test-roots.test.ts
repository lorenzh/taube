// Guard for the test root: `bun test` runs only `test/` (bunfig.toml), so a
// test file elsewhere is skipped unless CI runs it another way.
import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

// Test files outside `test/`, each with the reason CI still runs it.
const allowlist: Record<string, string> = {
  "plugins/taube/tests/permissions.test.ts":
    "run by the CI step `claude plugin test`",
};

const skippedNames = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
  ".worktrees",
]);

// Lists every `*.test.ts(x)` file below `dir` as a `/`-separated path,
// skipping dependency, build and worktree directories.
function findTestFiles(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (skippedNames.has(entry.name) || path === ".claude/worktrees")
        continue;
      found.push(...findTestFiles(dir, path));
    } else if (/\.test\.tsx?$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

// Returns one message per test file outside `test/` that the allowlist omits.
function misplacedTests(
  dir: string,
  allowed: Record<string, string>,
): string[] {
  return findTestFiles(dir)
    .filter((path) => !path.startsWith("test/") && !(path in allowed))
    .map(
      (path) =>
        `${path} is outside test/, so bun test and CI skip it. Move it into test/ or add it to the allowlist in test/test-roots.test.ts with a reason.`,
    );
}

test("every test file lies in test/ or on the allowlist", () => {
  expect(misplacedTests(root, allowlist)).toEqual([]);
});

test("every allowlist entry names an existing test file with a reason", () => {
  const files = new Set(findTestFiles(root));
  for (const [path, reason] of Object.entries(allowlist)) {
    expect(files.has(path)).toBe(true);
    expect(reason.trim()).not.toBe("");
  }
});

test("the guard fails on a test file outside test/ and skips ignored folders", () => {
  const scratch = mkdtempSync(join(tmpdir(), "test-roots-"));
  try {
    for (const dir of [
      "src/__tests__",
      "test",
      "node_modules/pkg",
      "dist",
      ".claude/worktrees/x",
      ".worktrees/y",
    ]) {
      mkdirSync(join(scratch, dir), { recursive: true });
    }
    for (const file of [
      "src/__tests__/stray.test.ts",
      "test/ok.test.ts",
      "node_modules/pkg/a.test.ts",
      "dist/d.test.ts",
      ".claude/worktrees/x/b.test.ts",
      ".worktrees/y/c.test.tsx",
    ]) {
      writeFileSync(join(scratch, file), "");
    }
    const failures = misplacedTests(scratch, {});
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("src/__tests__/stray.test.ts");
    expect(failures[0]).toContain("Move it into test/ or add it");
    expect(
      misplacedTests(scratch, { "src/__tests__/stray.test.ts": "reason" }),
    ).toEqual([]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
