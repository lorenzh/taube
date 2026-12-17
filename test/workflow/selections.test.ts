import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowTurn } from "../../src/workflow-dispatch.ts";
import { runWorkflow } from "../../src/workflow-run.ts";
import { WorkflowStubs } from "../../src/workflow-stubs.ts";
import {
  inspectWorkflow,
  validateWorkflow,
} from "../../src/workflow-validate.ts";

const role = {
  agent: { $setting: "role" },
  model: { $setting: "role.model" },
  effort: { $setting: "role.effort" },
  prompt: "Review",
};
const settings = {
  role: { type: "agent", default: "alpha" },
  "role.model": { type: "model", default: "opus" },
  "role.effort": { type: "effort", default: "medium" },
};
const flow = { version: 1, settings, steps: { review: role } };
let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "workflow-selections-"));
  const adapter = { argv: [process.execPath] };
  await writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({ agents: { alpha: adapter, beta: adapter } }),
  );
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

test("settings and inputs are independent across all eight override combinations", async () => {
  for (let mask = 0; mask < 8; mask++) {
    const overrides = [
      "role=beta",
      "role.model=new=id",
      "role.effort=high",
    ].filter((_, i) => mask & (1 << i));
    const program = await validateWorkflow(
      JSON.stringify({
        ...flow,
        inputs: { role: "string" },
        output: "$inputs.role",
      }),
      cwd,
      ["role=data"],
      true,
      { overrides, live: { edits: true } },
    );
    const target = mask & 1 ? "beta" : "alpha";
    expect(program.result.problems).toEqual([]);
    expect(program.result.targets).toEqual([target]);
    expect(program.result.warnings[0]).toContain(
      `steps.review (${target}): unverified selection. model and effort`,
    );
    const turns: WorkflowTurn[] = [];
    const run = await runWorkflow(program, {
      cwd,
      edits: true,
      dispatch: async (turn) => {
        turns.push(turn);
        return { native: "native", sessionId: "session", reply: "ok" };
      },
    });
    expect(run.output).toBe("data");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      target,
      model: mask & 2 ? "new=id" : "opus",
      effort: mask & 4 ? "high" : "medium",
    });
    expect(program.raw).toMatchObject(flow);
  }
});

test("rejects malformed keys, declarations, references and conversation ownership before target lookup", () => {
  for (const name of ["", "bad name", "a=b", "a\nb"]) {
    expect(
      inspectWorkflow(
        JSON.stringify({
          ...flow,
          settings: { ...settings, [name]: settings.role },
        }),
      ).result.ok,
    ).toBe(false);
  }
  for (const declaration of [
    { type: "agent" },
    { type: "agent", required: false },
    { type: "agent", required: true, default: "alpha" },
    { type: "agent", default: 1 },
    { ...settings.role, extra: true },
    { ...settings.role, description: 1 },
    { type: "other", default: "alpha" },
  ]) {
    expect(
      inspectWorkflow(
        JSON.stringify({
          ...flow,
          settings: { ...settings, other: declaration },
        }),
      ).result.ok,
    ).toBe(false);
  }
  for (const step of [
    { ...role, agent: undefined },
    { ...role, agent: " " },
    { ...role, agent: role.model },
    { ...role, model: { $setting: "missing" } },
    { ...role, effort: { $setting: "role.effort", extra: "" } },
    { ...role, model: {} },
    { ...role, agent: { $setting: 1 } },
    { ...role, agent: undefined, continue: "check" },
  ]) {
    const steps = { rounds: { repeat: { max: 1 }, steps: { check: step } } };
    expect(inspectWorkflow(JSON.stringify({ ...flow, steps })).result.ok).toBe(
      false,
    );
  }
  for (const key of ["agent", "model", "effort"] as const) {
    const steps = {
      ...flow.steps,
      next: { continue: "review", prompt: "more", [key]: role[key] },
    };
    expect(
      inspectWorkflow(JSON.stringify({ ...flow, steps })).result.problems[0]
        .rule,
    ).toBe("continue-inherits");
  }
});

test("assignment errors, missing settings and unavailable targets never open sessions", async () => {
  for (const overrides of [
    ["role"],
    ["=beta"],
    ["role="],
    ["unknown=x"],
    ["role=alpha", "role=beta"],
    ["role.model= "],
    ["role=absent"],
  ]) {
    const { result } = await validateWorkflow(
      JSON.stringify(flow),
      cwd,
      [],
      false,
      { overrides },
    );
    expect(result.ok, overrides.join(",")).toBe(false);
  }
  const required = {
    ...settings,
    "role.model": { type: "model", required: true },
  };
  const { result } = await validateWorkflow(
    JSON.stringify({ ...flow, settings: required }),
    cwd,
  );
  expect(result.problems).toEqual([
    {
      path: "steps.review.model",
      rule: "required-setting",
      message: expect.stringContaining("--set role.model=VALUE"),
    },
  ]);
  expect(result.problems[0].message).toContain("alpha");
  expect(result.warnings).toEqual([]);
});

test("repeat and spread display paths cannot enter stub or execution paths", async () => {
  const steps = {
    rounds: {
      repeat: { max: 2 },
      steps: { review: { ...role, continue: "review" } },
    },
    inspectDocs: { ...role, spread: "[1]" },
    more: { prompt: "more", continue: "review" },
  };
  const program = await validateWorkflow(
    JSON.stringify({ ...flow, steps }),
    cwd,
    [],
    false,
    { overrides: ["role=beta"], live: { edits: true } },
  );
  expect(program.result.problems).toEqual([]);
  for (const path of ["rounds#*.review", "inspectDocs[*]"])
    expect(
      () =>
        new WorkflowStubs(
          { $stubVersion: 1, byStep: {}, byPath: { [path]: "text" } },
          steps,
          program.result.limits,
        ),
    ).toThrow("Unknown stub");
  const turns: WorkflowTurn[] = [];
  const run = await runWorkflow(program, {
    cwd,
    edits: true,
    dispatch: async (turn) => {
      turns.push(turn);
      return { native: "native", sessionId: "session", reply: "ok" };
    },
  });
  expect(run.error).toBeNull();
  expect(turns.map((t) => t.step)).toEqual([
    "rounds#1.review",
    "rounds#2.review",
    "inspectDocs[0]",
    "more",
  ]);
  expect(turns.map((t) => t.sessionId)).toEqual([
    undefined,
    "session",
    undefined,
    "session",
  ]);
  expect(turns.every((t) => t.target === "beta")).toBe(true);
});

test("generated prompts use the resolved outer allowlist and reject child declarations and references", async () => {
  const prompt = { agent: "beta", prompt: "check" };
  for (const child of [
    { steps: { check: prompt } },
    { steps: { check: { ...prompt, agent: "alpha" } } },
    { steps: { check: role } },
    { steps: { check: prompt }, settings },
    { steps: { check: prompt }, inputs: { key: "string" } },
  ]) {
    const steps = {
      review: { ...role, when: "false" },
      plan: { workflow: JSON.stringify(child), readOnly: false },
    };
    const program = await validateWorkflow(
      JSON.stringify({ ...flow, steps }),
      cwd,
      [],
      false,
      { overrides: ["role=beta"], planAtRun: true },
    );
    expect(program.result.ok).toBe(true);
    const run = await runWorkflow(program, { cwd, edits: true, stub: {} });
    if (child.steps.check === prompt && Object.keys(child).length === 1)
      expect(run.output).toEqual({ plan: { check: "stub" } });
    else {
      expect(run.status).toBe("failed");
      if (child.steps.check.agent === "alpha")
        for (const part of ["plan", "check", "alpha", "beta"])
          expect(run.error).toContain(part);
    }
  }
});
