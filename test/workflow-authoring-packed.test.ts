import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { noCaller } from "./fixtures/caller-env.ts";
import { unpackCli } from "./fixtures/packed-cli.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

async function packed(dir: string) {
  const cli = await unpackCli(dir);
  await symlink(
    resolve(import.meta.dir, "../node_modules"),
    join(dir, "package/node_modules"),
    "dir",
  );
  return (cwd: string, args: string[], input = "") => {
    const child = Bun.spawnSync(
      [process.env.TAUBE_TEST_NODE ?? "node", cli, "workflow", ...args],
      {
        cwd,
        stdin: Buffer.from(input),
        timeout: scaled(12000),
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          ...noCaller,
          HOME: dir,
          LOSOFT_TAUBE_HOME: dir,
          CODEX_THREAD_ID: "fixture-caller",
        },
      },
    );
    const output = child.stdout.toString();
    expect(output.length, child.stderr.toString()).toBeGreaterThan(0);
    return { code: child.exitCode, value: JSON.parse(output) };
  };
}

test("packed workflow eval uses transform validation, timeout and serialized JSON byte limits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-eval-"));
  try {
    const cli = await packed(dir);
    const evaluate = (source: string, ...args: string[]) =>
      cli(dir, ["eval", source, ...args]);
    expect(evaluate("-1")).toEqual({ code: 0, value: -1 });
    expect(evaluate("$inputs")).toEqual({ code: 0, value: {} });
    expect(evaluate("null")).toEqual({ code: 0, value: null });
    expect(evaluate('$lookup({}, "absent")').value.problems[0].message).toBe(
      "Empty transform result.",
    );
    expect(evaluate("$now()").value.problems[0].message).toContain(
      "deterministic",
    );
    expect(
      evaluate("($f := function($n){$n = 0 ? 0 : $f($n-1)}; $f(10000000))")
        .value.problems[0].message,
    ).toContain("1 second");
    const text = "é".repeat((1048576 - 2) / 2);
    const file = join(dir, "bindings.json");
    await writeFile(file, JSON.stringify({ v: text }));
    expect(evaluate("$v", "--values", file)).toEqual({ code: 0, value: text });
    expect(
      evaluate('$v & "x"', "--values", file).value.problems[0].message,
    ).toContain("1048576");
    await writeFile(file, JSON.stringify({ v: `${text}x` }));
    expect(
      evaluate("$length($v)", "--values", file).value.problems[0].message,
    ).toContain("1048576");
    expect(await readdir(dir)).not.toContain("workflows");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("named run and validate share the invocation project even with a different execution cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-name-"));
  try {
    const cli = await packed(dir);
    const root = join(dir, "project");
    const nested = join(root, "sub");
    const other = join(dir, "other");
    const named = join(root, ".taube", "workflows", "audit.json");
    const graph = (value: number) =>
      JSON.stringify({
        version: 1,
        steps: { v: { transform: String(value) } },
      });
    await mkdir(nested, { recursive: true });
    await mkdir(join(root, ".taube/workflows"), { recursive: true });
    await mkdir(join(other, ".taube/workflows"), { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(
      0,
    );
    await writeFile(named, graph(1));
    await writeFile(join(other, ".taube/workflows/audit.json"), "{}");
    await writeFile(join(other, "audit.json"), graph(2));
    await writeFile(join(other, "audit"), graph(3));
    const invoke = (cmd: string, arg: string, input = "") =>
      cli(nested, [cmd, arg, "--cwd", other], input);
    expect(invoke("validate", "audit").code).toBe(0);
    expect(invoke("validate", "plugin:audit").code).toBe(2);
    await symlink(
      join(other, "audit.json"),
      join(root, ".taube/workflows/escape.json"),
    );
    expect(invoke("validate", "escape").code).toBe(2);
    for (const [arg, want, file] of [
      ["audit", 1, named],
      ["audit.json", 2, join(other, "audit.json")],
      ["./audit", 3, join(other, "audit")],
      ["-", 4, null],
    ] as const) {
      const run = invoke("run", arg, graph(4));
      expect(run.value.output).toEqual({ v: want });
      const snapshot = cli(nested, ["watch", "--all", "--once"]).value;
      const row = snapshot.runs.find(
        (r: { runId: string }) => r.runId === run.value.runId,
      );
      expect(row.workflow).toEqual({
        name: arg === "audit" ? "audit" : null,
        file,
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bundled workflows execute review, verification and discussion with stubs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-examples-"));
  try {
    const cli = await packed(dir);
    const adapter = join(dir, "adapters", "claude-acp");
    await mkdir(adapter, { recursive: true });
    await writeFile(
      join(adapter, "active.json"),
      JSON.stringify({
        manifest: {
          id: "claude-acp",
          name: "Claude",
          version: "1.0.0",
          description: "fixture",
          distribution: {
            npx: { package: "@agentclientprotocol/claude-agent-acp@1.0.0" },
          },
        },
        installation: {
          version: "1.0.0",
          command: process.execPath,
          args: [],
          env: {},
        },
      }),
    );
    const examples = join(
      dir,
      "package/plugins/taube/skills/taube-docs/references/examples",
    );
    const revision = "380fcc5edc96836bf062717da662841746e63e64";
    const pinnedReview = {
      status: "approved",
      findings: [],
      citations: [`lorenzh/taube@${revision}:README.md:5`],
      missingEvidence: [],
    };
    const cases = [
      {
        file: "review-fix.json",
        flags: ["--accept-edits"],
        replies: {
          byStep: { review: { ready: false, instruction: "repair link" } },
          byPath: { "rounds#2.review": { ready: true, instruction: "" } },
        },
        output: {
          count: 2,
          done: true,
          last: { review: { ready: true, instruction: "" } },
        },
      },
      {
        file: "review-ownership.json",
        flags: ["--accept-edits"],
        replies: {
          byStep: {
            implement: "implemented",
            verify: { ready: false, instruction: "repair link" },
            repair: "repaired",
          },
          byPath: { "rounds#2.verify": { ready: true, instruction: "" } },
        },
        output: {
          count: 2,
          done: true,
          last: {
            implement: "implemented",
            verify: { ready: true, instruction: "" },
          },
        },
      },
      {
        file: "pinned-review.json",
        flags: [
          "--input",
          "repository=lorenzh/taube",
          "--input",
          `revision=${revision}`,
          "--input",
          "task=Check the README heading",
          "--input",
          `excerpts=lorenzh/taube@${revision}:README.md:5 # Taube`,
        ],
        replies: {
          byStep: {
            review: {
              status: "missing-evidence",
              findings: [],
              citations: [],
              missingEvidence: ["Original line number for the README heading"],
            },
          },
          byPath: { "rounds#2.review": pinnedReview },
        },
        output: { count: 2, done: true, last: { review: pinnedReview } },
      },
      {
        file: "verify-sections.json",
        flags: [],
        replies: {
          byStep: { verify: { accurate: true } },
          byPath: { "verify[1]": { accurate: false } },
        },
        output: [
          { section: "Installation", accurate: true },
          { section: "Usage", accurate: false },
        ],
      },
      {
        file: "bounded-discussion.json",
        flags: [
          "--set",
          "first.agent=claude",
          "--input",
          "topic=Keep both formats?",
        ],
        replies: {
          byStep: {
            first: { assessment: "Keep both for compatibility." },
            second: { assessment: "Retire the legacy format." },
            mediator: {
              ready: false,
              recommendation: "Defer until usage is known.",
              openPoints: ["Legacy format usage"],
            },
          },
          byPath: {
            "rounds#2.first": { assessment: "Usage is still unknown." },
          },
        },
        output: {
          count: 2,
          done: false,
          state: { openPoints: ["Legacy format usage"] },
          last: {
            first: { assessment: "Usage is still unknown." },
            second: { assessment: "Retire the legacy format." },
            mediator: {
              ready: false,
              recommendation: "Defer until usage is known.",
              openPoints: ["Legacy format usage"],
            },
          },
        },
      },
    ];
    for (const example of cases) {
      const file = join(examples, example.file);
      const args = [file, "--cwd", dir, ...example.flags];
      const checked = cli(dir, ["validate", ...args]);
      expect(checked.value.problems).toEqual([]);
      const stub = join(dir, "replies.json");
      await writeFile(
        stub,
        JSON.stringify({ $stubVersion: 1, ...example.replies }),
      );
      const run = cli(dir, ["run", ...args, "--stub", stub]);
      expect(run.value.error).toBeNull();
      expect(run.code).toBe(0);
      expect(run.value.status).toBe("completed");
      expect(run.value.totals.dispatches).toBe(0);
      expect(run.value.output).toEqual(example.output);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
