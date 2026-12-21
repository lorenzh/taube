import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { noCaller } from "./fixtures/caller-env.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
let home: string;
const node = Bun.which("node") as string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "workflow-cli-"));
});
afterEach(async () => {
  await rm(home, { force: true, recursive: true });
});
async function invoke(args: string[], source = "", help = false) {
  const log = join(home, "calls");
  await writeFile(log, "");
  const child = Bun.spawn(
    [
      node,
      "--require",
      resolve(import.meta.dir, "fixtures/installed-only-hooks.cjs"),
      resolve(import.meta.dir, "../src/cli.ts"),
      "workflow",
      "validate",
      ...args,
    ],
    {
      env: {
        ...process.env,
        ...noCaller,
        HOME: home,
        PATH: home,
        LOSOFT_TAUBE_HOME: home,
        TAUBE_REGISTRY_FILE: undefined,
        TAUBE_OFFLINE: "",
        TAUBE_TEST_REFUSE_CALLS: "1",
        TAUBE_TEST_CALL_LOG: log,
      },
      stdin: new Blob([source]),
      stdout: "pipe",
      stderr: "pipe",
      cwd: home,
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(err).toBe("");
  expect(await readFile(log, "utf8")).toBe("loaded\n");
  return { code, result: help ? out : JSON.parse(out) };
}
function graph(steps: Record<string, unknown>, top = {}) {
  return JSON.stringify({ version: 1, steps, ...top });
}
test("validates file and stdin and prints one report for input, file and usage failures", async () => {
  const source = graph(
    { a: { transform: "$inputs.n" } },
    { inputs: { n: "number" } },
  );
  await writeFile(join(home, "flow.json"), source);
  const file = await invoke(["flow.json", "--input", "n=3"]);
  expect(file.code).toBe(0);
  expect(Object.keys(file.result).sort()).toEqual(
    [
      "ok",
      "problems",
      "steps",
      "targets",
      "limits",
      "dispatchBound",
      "warnings",
    ].sort(),
  );
  expect(await invoke(["-"], source)).toEqual(file);
  for (const args of [
    [],
    ["flow.json", "--stub"],

    ["flow.json", "--input", "n=no"],
  ]) {
    const rejected = await invoke(args);
    expect(rejected.code).toBe(2);
    expect(rejected.result.ok).toBe(false);
  }
  for (const [args, hint] of [
    [["flow.json", "extra.json"], "one workflow"],
    [["a.b"], "identifier"],
    [["missing.json"], "missing.json"],
  ] as const) {
    const rejected = await invoke([...args]);
    expect(rejected.code).toBe(2);
    expect(rejected.result.problems[0].message).toContain(hint);
  }
});
test("validate distinguishes unknown options from invalid definitions at exit 2", async () => {
  for (const flag of ["--no-such-flag", "--detach"]) {
    const option = await invoke([flag]);
    expect(option.code).toBe(2);
    expect(option.result.problems[0]).toMatchObject({
      rule: "usage",
      message: expect.stringContaining(flag),
    });
  }
  const invalid = await invoke(["-"], graph({ bad: { agent: "fixture" } }));
  expect(invalid.code).toBe(2);
  expect(invalid.result.problems[0].rule).not.toBe("usage");
});

test("uses offline resolver and applies safe off mapping to inherited targets at the effective cwd", async () => {
  const cwd = join(home, "workspace");
  await mkdir(cwd);
  await writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({ agents: { local: { argv: [node] } } }),
  );
  const { result } = await invoke(
    ["-", "--cwd", cwd, "--accept-edits"],
    graph({
      a: { agent: "local", prompt: "work" },
      b: { continue: "a", readOnly: true, prompt: "review" },
      c: { agent: "missing-fixture", prompt: "missing" },
      d: { agent: "codex", prompt: "uninstalled" },
    }),
  );
  expect(
    result.problems.map((p: { path: string; rule: string }) => [
      p.path,
      p.rule,
    ]),
  ).toEqual([
    ["steps.b.readOnly", "readonly-mode-unavailable"],
    ["steps.c.agent", "target_unknown"],
    ["steps.d.agent", "target_not_installed"],
  ]);
  expect(result.problems[2].message).toContain("install");
});
test("validates a registered mapped launcher, ordered loop steps, and the uncapped retry bound", async () => {
  const root = join(home, "adapters", "claude-acp");
  await mkdir(root, { recursive: true });
  const manifest = {
    id: "claude-acp",
    name: "Claude",
    version: "1.0.0",
    description: "fixture",
    distribution: {
      npx: { package: "@agentclientprotocol/claude-agent-acp@1.0.0" },
    },
  };
  await writeFile(
    join(root, "active.json"),
    JSON.stringify({
      manifest,
      installation: { version: "1.0.0", command: node, args: [], env: {} },
    }),
  );
  const marker = "$" + "{";
  const { result, code } = await invoke(
    ["-", "--accept-edits"],
    graph(
      {
        a: { agent: "claude", readOnly: true, prompt: "one" },
        loop: {
          repeat: { max: 2 },
          steps: {
            fan: {
              when: "false",
              prompt: ["element", `${marker}$index}${marker}$item}`],
              agent: "claude",
              spread: "[1]",
              schema: { type: "array" },
              readOnly: true,
            },
          },
        },
      },
      { limits: { maxSpread: 3, maxDispatches: 5 } },
    ),
  );
  expect(result.problems).toEqual([]);
  expect(code).toBe(0);
  expect(result.dispatchBound).toBe(38);
  expect(result.warnings[0]).toContain("38");
  expect(result.targets).toEqual(["claude"]);
  expect(result.steps[1].steps[0]).toMatchObject({
    id: "fan",
    kind: "agent",
    schema: true,
    readOnly: true,
  });
});

test("validate applies the invocation's write policy without creating a checkout", async () => {
  await writeFile(
    join(home, ".acpxrc.json"),
    JSON.stringify({ agents: { local: { argv: [node] } } }),
  );
  const fan = { agent: "local", prompt: "x", spread: "[1]" };
  for (const flags of [["--accept-edits"], ["--permission-mode", "caller"]]) {
    const rejected = await invoke(["-", ...flags], graph({ fan }));
    expect(rejected.result.problems[0].message).toContain('true or "shared"');
    const placed = await invoke(
      ["-", ...flags],
      graph({ fan: { ...fan, worktree: "shared" } }),
    );
    if (flags.includes("--accept-edits")) expect(placed.code).toBe(0);
    else
      expect(placed.result.problems[0].rule).toBe("readonly-mode-unavailable");
  }
  const isolated = graph({ fan: { ...fan, worktree: true } });
  expect((await invoke(["-"], isolated)).result.problems[0].message).toContain(
    "--worktree",
  );
  expect(
    (await invoke(["-", "--worktree", "--accept-edits"], isolated)).code,
  ).toBe(0);
});

test("workflow help is text and file, name and cwd diagnostics are distinct", async () => {
  const help = await invoke(["--help"], "", true);
  expect(help.code).toBe(0);
  expect(help.result).toContain("taube workflow validate");
  expect((await invoke(["a.b"])).result.problems[0].message).toContain(
    "identifier",
  );
  expect((await invoke(["missing.json"])).result.problems[0].message).toContain(
    "missing.json",
  );
  const missing = join(home, "absent-cwd");
  const result = await invoke(
    ["-", "--cwd", missing],
    graph({ a: { agent: "fixture", prompt: "hi" } }),
  );
  expect(result.code).toBe(2);
  expect(result.result.problems[0].message).toContain("absent-cwd");
});
