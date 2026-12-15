import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as installed from "../../src/installed-target.ts";
import type { WorkflowTurn } from "../../src/workflow-dispatch.ts";
import { runWorkflow } from "../../src/workflow-run.ts";
import { validateWorkflow } from "../../src/workflow-validate.ts";

let cwd: string;
const originalHome = process.env.LOSOFT_TAUBE_HOME;
const originalPath = process.env.PATH;

async function install(id: string, managed = false) {
  const dir = join(cwd, "adapters", id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "active.json"),
    JSON.stringify({
      manifest: {
        id,
        name: id,
        version: "1.0.0",
        description: "fixture",
        distribution: { npx: { package: `${id}@1.0.0` } },
      },
      installation: {
        command: process.execPath,
        args: [],
        env: {},
        version: "1.0.0",
        ...(managed && { managed: true }),
      },
    }),
  );
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "workflow-modes-"));
  process.env.LOSOFT_TAUBE_HOME = cwd;
  process.env.PATH = cwd;
  await install("claude-acp", true);
  await install("codex-acp");
  await install("grok-build");
});
afterEach(async () => {
  process.env.LOSOFT_TAUBE_HOME = originalHome;
  process.env.PATH = originalPath;
  await rm(cwd, { force: true, recursive: true });
});

const prompt = (agent: string) => ({ agent, prompt: "Check" });
const grok = { ...prompt("grok"), model: "grok-4.7" };
const earlier = { first: prompt("claude"), second: prompt("codex") };
const source = (steps: object) => JSON.stringify({ version: 1, steps });

async function run(
  text: string,
  options: Partial<Parameters<typeof runWorkflow>[1]> = {},
) {
  const program = await validateWorkflow(text, cwd, [], false, {
    planAtRun: true,
  });
  expect(program.result.problems).toEqual([]);
  const turns: WorkflowTurn[] = [];
  const result = await runWorkflow(program, {
    cwd,
    edits: false,
    dispatch: async (turn) => {
      turns.push(turn);
      return {
        sessionId: turn.requestId,
        native: turn.sessionId ?? turn.requestId,
        reply: "ok",
      };
    },
    ...options,
  });
  return { result, turns };
}

test("ordinary Grok and explicit read-only fail before earlier Claude and Codex calls", async () => {
  for (const readOnly of [undefined, true]) {
    const text = source({ ...earlier, third: { ...grok, readOnly } });
    const edits = readOnly === true;
    const { result: validation } = await validateWorkflow(
      text,
      cwd,
      [],
      false,
      { live: { edits } },
    );
    expect(validation.problems).toEqual([
      {
        path: "steps.third.readOnly",
        rule: "readonly-mode-unavailable",
        message: expect.stringContaining(
          "steps.third (grok, edits-off, launcher provenance: registry-install)",
        ),
      },
    ]);
    expect(validation.warnings).toContainEqual(
      expect.stringContaining("unverified selection"),
    );
    const { result, turns } = await run(text, { edits });
    expect(result).toMatchObject({
      status: "failed",
      failure: { code: "mode_unavailable" },
      totals: { dispatches: 0 },
    });
    expect(result.error).toContain("no trusted safe off mapping");
    expect(turns).toEqual([]);
  }
});

test("dynamic children preflight even unused targets and missing dynamic grants", async () => {
  const text = source({
    ...earlier,
    permittedOnly: { ...grok, when: "false" },
    generated: {
      workflow: JSON.stringify({ steps: { child: prompt("codex") } }),
    },
  });
  const { result, turns } = await run(text, {
    edits: true,
    callerPermissions: true,
  });
  expect(result.error).toContain("steps.generated (grok, edits-off");
  expect(result).toMatchObject({ failure: { code: "mode_unavailable" } });
  expect(turns).toEqual([]);
});

test("opens only checked launchers and preserves authorized edit and caller flags", async () => {
  const text = source({
    ...earlier,
    third: grok,
    stricter: { continue: "first", prompt: "Read", readOnly: true },
  });
  const { turns, result } = await run(text, {
    edits: true,
    callerPermissions: true,
  });
  expect(result.status).toBe("completed");
  expect(
    turns.map((turn) => [
      turn.target,
      turn.edits,
      turn.callerPermissions,
      turn.checkedMode?.launcher.source,
    ]),
  ).toEqual([
    ["claude", true, true, "managed"],
    ["codex", true, true, "registry-install"],
    ["grok", true, true, "registry-install"],
    ["claude", false, false, "managed"],
  ]);

  const rejected = await run(
    source({
      ...earlier,
      third: grok,
      follow: { continue: "third", prompt: "Read", readOnly: true },
    }),
    { edits: true },
  );
  expect(rejected.result.error).toContain("steps.follow (grok, edits-off");
  expect(rejected.turns).toEqual([]);
});

test("launcher lookup is cached across continuation modes and generated steps", async () => {
  const resolve = spyOn(installed, "workflowInstalledAdapter");
  try {
    const text = source({
      ...earlier,
      follow: { continue: "first", prompt: "Read", readOnly: true },
      generated: {
        workflow: JSON.stringify({ steps: { child: prompt("codex") } }),
      },
    });
    const { result, turns } = await run(text, { edits: true });
    expect(result.error).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(turns.at(-1)).toMatchObject({
      target: "codex",
      edits: false,
      callerPermissions: false,
    });
  } finally {
    resolve.mockRestore();
  }
});

test("only worktree-relative launchers may defer and unresolved run eligibility fails closed", async () => {
  await writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        relative: { argv: ["./missing"] },
        custom: { argv: [process.execPath] },
      },
    }),
  );
  const relative = source({ ...earlier, task: prompt("relative") });
  const { result: offline } = await validateWorkflow(relative, cwd, [], false, {
    worktree: true,
  });
  expect(offline.problems).toEqual([]);
  expect(offline.warnings[0]).toContain("unverified mode");
  const { result, turns } = await run(relative, { edits: true });
  expect(result).toMatchObject({ failure: { code: "mode_unavailable" } });
  expect(result.error).toContain("missing executable");
  expect(turns).toEqual([]);

  const custom = await run(source({ ...earlier, task: prompt("custom") }));
  expect(custom.result.error).toContain("provenance: worktree-override");
  expect(custom.turns).toEqual([]);

  const receipt = join(cwd, "adapters", "grok-build", "active.json");
  const installation = await Bun.file(receipt).json();
  installation.installation.command = join(cwd, "missing-adapter");
  await writeFile(receipt, JSON.stringify(installation));
  const absent = source({ ...earlier, task: grok });
  expect(
    (await validateWorkflow(absent, cwd, [], false, { worktree: true })).result
      .problems[0]?.rule,
  ).toBe("target_not_installed");
  expect((await run(absent)).turns).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "verified PATH and configured launchers still lack trusted edits-off",
  async () => {
    await rm(join(cwd, "adapters", "codex-acp"), { recursive: true });
    const dir = join(cwd, "packages", "codex-acp");
    const executable = join(dir, "entry");
    await mkdir(dir, { recursive: true });
    await writeFile(executable, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@agentclientprotocol/codex-acp",
        version: "2.13.0",
        bin: { "codex-acp": "entry" },
      }),
    );
    await symlink(executable, join(cwd, "codex-acp"));
    const text = source({ check: prompt("codex") });
    expect(
      (await validateWorkflow(text, cwd)).result.problems[0]?.message,
    ).toContain("provenance: path");
    await writeFile(
      join(cwd, "config.json"),
      JSON.stringify({
        agents: { configured: { argv: [process.execPath] } },
      }),
    );
    expect(
      (await validateWorkflow(source({ check: prompt("configured") }), cwd))
        .result.problems[0]?.message,
    ).toContain("provenance: user-config");
  },
);

test("explicit stubs execute unsupported Grok without launcher checks", async () => {
  const { turns, result } = await run(source({ review: grok }), { stub: {} });
  expect(result).toMatchObject({
    status: "completed",
    totals: { dispatches: 0 },
  });
  expect(turns).toEqual([]);
});
