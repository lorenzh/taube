import { expect, test } from "bun:test";
import { relative } from "node:path";
import { timeoutProblems } from "./fixtures/timeout-scan.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const root = `${import.meta.dir}/..`;
const self = relative(root, import.meta.path);

// Every test file but this one, which holds the samples as strings. Helpers
// that are not test files, such as `fixtures/fake-ssh.cjs`, never match.
async function testFiles() {
  const paths: string[] = [];
  for await (const path of new Bun.Glob("test/**/*.test.ts").scan(root)) {
    if (path !== self) paths.push(path);
  }
  return paths.sort();
}

function messages(source: string, helper = true) {
  const text = helper ? `${source}${helperCall}` : source;
  return timeoutProblems("scratch.test.ts", text).map(
    (problem) => `${problem.line}: ${problem.message}`,
  );
}

// Appended, so the samples keep their line numbers.
const helperCall = `\nuseCliTestTimeout();\n`;

test("every test file wraps its timeouts in scaled() and sets the CLI default when it spawns", async () => {
  const found: string[] = [];
  for (const path of await testFiles()) {
    const text = await Bun.file(`${root}/${path}`).text();
    for (const problem of timeoutProblems(path, text)) {
      found.push(`${path}:${problem.line}: ${problem.message}`);
    }
  }
  expect(found).toEqual([]);
});

test("a bare number as the third argument of a test fails and names scaled()", () => {
  const found = messages(
    `test("slow", async () => {\n  work();\n}, 60_000);\n`,
  );
  expect(found).toHaveLength(1);
  expect(found[0]).toStartWith("3: test timeout 60_000");
  expect(found[0]).toContain("scaled(ms)");
});

test("test variants, hooks and options objects are checked", () => {
  const found = messages(
    [
      `it("a", fn, 5000);`,
      `test.each([1])("b", fn, 5000);`,
      `test.skipIf(x)("c", fn, 5000);`,
      `test.if(x)("d", fn, { timeout: 5000 });`,
      `test.serial("e", fn, 2 * 60_000);`,
      `beforeAll(fn, 5000);`,
      `afterEach(fn, { timeout: 5000 });`,
    ].join("\n"),
  );
  expect(found.map((entry) => entry.split(":")[0])).toEqual([
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
  ]);
});

test("timeout options of spawn calls and setTimeout literals fail", () => {
  const found = messages(
    [
      `Bun.spawn(["a"], { timeout: 5000 });`,
      `Bun.spawnSync(["a"], { timeout: 5_000 });`,
      `execFile("a", [], { timeout: 5000 }, done);`,
      `spawn("a", { timeout: 5000 });`,
      `setTimeout(done, 500);`,
    ].join("\n"),
  );
  expect(found.map((entry) => entry.split(":")[0])).toEqual([
    "1",
    "2",
    "3",
    "4",
    "5",
  ]);
  expect(found.every((entry) => entry.includes("scaled(ms)"))).toBe(true);
});

test("a bare delay of a setTimeout method fails in either position", () => {
  const found = messages(
    [
      `socket.setTimeout(3000, done);`,
      `server.setTimeout(5_000);`,
      `socket?.setTimeout(1000, done);`,
      `globalThis.setTimeout(done, 500);`,
    ].join("\n"),
  );
  expect(found.map((entry) => entry.split(":")[0])).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
  expect(found[0]).toStartWith("1: setTimeout delay 3000");
  expect(found.every((entry) => entry.includes("scaled(ms)"))).toBe(true);
});

test("scaled values, the default and plain data pass", () => {
  expect(
    messages(
      [
        `test("a", fn, scaled(60_000));`,
        `test("b", fn);`,
        `test("c", fn, { timeout: scaled(5000) });`,
        `beforeAll(fn, cliTestTimeoutMs);`,
        `Bun.spawn(["a"], { timeout: scaled(5000) });`,
        `setTimeout(done, scaled(500));`,
        `socket.setTimeout(scaled(3000), done);`,
        `const fixture = { timeout: 5000 };`,
        `const hit = /a(b)/.exec("ab");`,
        `foo(fn, 5000);`,
      ].join("\n"),
    ),
  ).toEqual([]);
});

test.each([
  ["Bun.spawn", `Bun.spawn(["a"]);`],
  ["Bun.spawnSync", `Bun.spawnSync(["a"]);`],
  ["Bun.$", "await Bun.$`a`;"],
  ["child_process import", `import { spawn } from "node:child_process";`],
  ["bun import", `import { spawnSync } from "bun";`],
  ["require", `const cp = require("child_process");`],
  ["dynamic import", `const cp = await import("node:child_process");`],
])("a file that uses %s without useCliTestTimeout() fails", (_name, code) => {
  const found = messages(code, false);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("useCliTestTimeout()");
});

test("a spawning file with the helper, and a file that spawns nothing, pass", () => {
  expect(messages(`Bun.spawn(["a"]);`)).toEqual([]);
  expect(messages(`const hit = /a(b)/.exec("ab");`)).toEqual([]);
});

test("TAUBE_TEST_TIMEOUT_SCALE=4 multiplies scaled() and the CLI default", () => {
  const { stdout, exitCode } = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const t = await import(${JSON.stringify(`${root}/test/fixtures/timeouts.ts`)});
       console.log(JSON.stringify([t.scaled(60_000), t.cliTestTimeoutMs]));`,
    ],
    {
      env: { ...process.env, TAUBE_TEST_TIMEOUT_SCALE: "4" },
      timeout: scaled(20_000),
    },
  );
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout.toString())).toEqual([240_000, 120_000]);
});
