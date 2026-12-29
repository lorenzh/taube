// Guard for the caller and color variables of the session that runs the suite.
// Without isolation, a spawned CLI detects that session as its caller (which
// conflicts with explicit caller flags) and Node warns on stderr when both
// FORCE_COLOR and NO_COLOR are set.
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inheritedTestVars } from "./fixtures/inherited-env.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const polluted: Record<string, string> = {
  CLAUDE_CODE_SESSION_ID: "parent-session",
  CLAUDECODE: "1",
  CODEX_THREAD_ID: "parent-thread",
  GROK_SESSION_ID: "parent-grok",
  FORCE_COLOR: "1",
  NO_COLOR: "1",
};

test("the preload drops the inherited variables of the running process", () => {
  for (const name of inheritedTestVars)
    expect([name, process.env[name]]).toEqual([name, undefined]);
});

test("the preload cleans a suite that a polluted session starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "env-isolation-"));
  try {
    const names = JSON.stringify(inheritedTestVars);
    await writeFile(
      join(dir, "inner.test.ts"),
      `import { expect, test } from "bun:test";
test("no inherited variable survives", () => {
  for (const name of ${names}) expect([name, process.env[name]]).toEqual([name, undefined]);
});
`,
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "--preload",
        resolve(import.meta.dir, "fixtures/clean-env.ts"),
        "inner.test.ts",
      ],
      { cwd: dir, env: { ...process.env, ...polluted } },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Returns one message per test file that spawns a CLI with caller flags and an
// unfiltered `process.env`, instead of filtering it through `noCaller`.
export function unfilteredCallerSpawns(files: Map<string, string>): string[] {
  const failures: string[] = [];
  for (const [path, source] of files) {
    if (!source.includes("...process.env")) continue;
    if (!/"--caller-session-id",|"--caller-harness",/.test(source)) continue;
    // A test in a subdirectory of test/ reaches the fixture through "../".
    if (/from "(?:\.\.?\/)+fixtures\/caller-env\.ts"/.test(source)) continue;
    failures.push(
      `${path} passes caller flags to a spawned CLI but never imports noCaller from test/fixtures/caller-env.ts. Spread noCaller after process.env in that spawn environment.`,
    );
  }
  return failures;
}

function testSources(dir: string) {
  const sources = new Map<string, string>();
  for (const entry of readdirSync(dir, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (!entry.isFile() || !entry.name.endsWith(".test.ts")) continue;
    const path = join(entry.parentPath, entry.name);
    sources.set(path, readFileSync(path, "utf8"));
  }
  return sources;
}

test("no test spawns a CLI with caller flags and an unfiltered process.env", () => {
  const sources = testSources(import.meta.dir);
  // The samples below are strings for the scan itself, not a spawn.
  sources.delete(join(import.meta.dir, "env-isolation.test.ts"));
  expect(unfilteredCallerSpawns(sources)).toEqual([]);
});

test("the scan reports an unfiltered spawn and accepts a filtered one", () => {
  const unfiltered = `env: { ...process.env }, args: ["--caller-harness", "x"]`;
  expect(unfilteredCallerSpawns(new Map([["a.test.ts", unfiltered]]))).toEqual([
    expect.stringContaining("a.test.ts passes caller flags"),
  ]);
  for (const from of [
    "./fixtures/caller-env.ts",
    "../fixtures/caller-env.ts",
  ]) {
    const filtered = `import { noCaller } from "${from}";\n${unfiltered}`;
    expect(
      unfilteredCallerSpawns(new Map([["a.test.ts", filtered]])),
      from,
    ).toHaveLength(0);
  }
  const noFlags = `env: { ...process.env }`;
  expect(
    unfilteredCallerSpawns(new Map([["a.test.ts", noFlags]])),
  ).toHaveLength(0);
});
