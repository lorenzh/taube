import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startSession } from "../../src/sessions.ts";
import { defaultLimits } from "../../src/workflow-format.ts";
import { createRun } from "../../src/workflow-journal.ts";
import { commitOutcome } from "../../src/workflow-store.ts";
import { noCaller } from "../fixtures/caller-env.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
let cwd: string, root: string;
const original = process.env.LOSOFT_TAUBE_HOME;
const definition = {
  version: 1,
  settings: {
    who: { type: "agent", default: "absent" },
    model: { type: "model", required: true },
    effort: { type: "effort", default: "low" },
  },
  inputs: { who: "string" },
  steps: {
    review: {
      agent: { $setting: "who" },
      model: { $setting: "model" },
      effort: { $setting: "effort" },
      prompt: "Read $" + "{$inputs.who}",
    },
  },
};
const resolvedSettings = {
  who: "peer",
  model: "alternate[effort=high]",
  effort: "high",
};
const flags = Object.entries(resolvedSettings).flatMap(([k, v]) => [
  "--set",
  `${k}=${v}`,
]);
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "workflow-live-"));
  root = join(cwd, "workflows");
  process.env.LOSOFT_TAUBE_HOME = cwd;
  const argv = [
    Bun.which("node"),
    resolve(import.meta.dir, "../../fixtures/agent.ts"),
    "claude",
  ];
  await writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({
      agents: { peer: { argv }, silent: { argv: [...argv, "unconfirmed"] } },
    }),
  );
  await mkdir(root);
  await writeFile(join(root, "audit.json"), JSON.stringify(definition));
});
afterEach(async () => {
  if (original === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = original;
  await rm(cwd, { recursive: true, force: true });
});

function cli(...args: string[]) {
  const child = Bun.spawnSync(
    ["node", resolve(import.meta.dir, "../../src/cli.ts"), "workflow", ...args],
    {
      cwd,
      env: {
        ...process.env,
        ...noCaller,
        HOME: cwd,
        CODEX_THREAD_ID: "test",
        TAUBE_OFFLINE: "1",
      },
    },
  );
  const out = child.stdout.toString();
  return {
    code: child.exitCode,
    err: child.stderr.toString(),
    result: out ? JSON.parse(out) : undefined,
  };
}

test.skipIf(process.platform !== "linux")(
  "an interrupted CLI run keeps its default agent, required model and overridden effort",
  async () => {
    const file = join(root, "audit.json");
    const settings = {
      ...definition.settings,
      who: { type: "agent", default: "peer" },
    };
    await writeFile(file, JSON.stringify({ ...definition, settings }));
    // Pause evaluation of the first prompt after the manifest is durable.
    const invocation = join(cwd, "startup-stall");
    await mkdir(invocation);
    const child = Bun.spawn(
      [
        "node",
        "--require",
        resolve(import.meta.dir, "../fixtures/workflow-worker-barrier.cjs"),
        resolve(import.meta.dir, "../../src/cli.ts"),
        "workflow",
        "run",
        "audit",
        "--cwd",
        cwd,
        "--accept-edits",
        "--input",
        "who=before",
        "--set",
        `model=${resolvedSettings.model}`,
        "--set",
        "effort=high",
      ],
      {
        cwd: invocation,
        env: {
          ...process.env,
          ...noCaller,
          HOME: cwd,
          TAUBE_OFFLINE: "1",
          CODEX_THREAD_ID: "test",
        },
        stderr: "pipe",
      },
    );
    const ready = () => Bun.file(join(invocation, "generations")).exists();
    try {
      for (
        let i = 0;
        i < 250 && child.exitCode === null && !(await ready());
        i++
      )
        await Bun.sleep(20);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    expect(await ready(), await new Response(child.stderr).text()).toBe(true);
    const [id] = (await readdir(root)).filter((name) => name.startsWith("wf-"));
    const manifest = await Bun.file(join(root, id, "run.json")).json();
    expect(manifest.resolvedSettings).toEqual(resolvedSettings);
    expect(await readdir(cwd)).not.toContain("sessions");
    const journal = await readFile(join(root, id, "events.jsonl"), "utf8");
    expect(journal).toContain('"type":"dispatch_started"');
    expect(journal).not.toContain('"type":"prompt_selected"');
    await writeFile(file, "{}");
    const resumed = cli("continue", id);
    expect(resumed.code, resumed.err).toBe(0);
    expect(JSON.parse(resumed.result.output.review)).toMatchObject({
      instruction: "Read before",
      selections: { model: resolvedSettings.model, effort: "high" },
    });
  },
);

test("live mode checks use the effective target before any run, while stub runs remain offline", async () => {
  const args = ["run", "audit", "--input", "who=file", ...flags];
  const rejected = cli(...args);
  expect(rejected.code).toBe(1);
  expect(rejected.result.failure.code).toBe("mode_unavailable");
  expect(rejected.result.problems).toEqual([
    {
      path: "steps.review.agent",
      rule: "readonly-mode-unavailable",
      message: expect.stringContaining("(setting who) (peer, edits-off"),
    },
  ]);
  expect(cli("wait", rejected.result.runId).result.problems).toEqual(
    rejected.result.problems,
  );
  expect(rejected.result.totals.dispatches).toBe(0);
  expect(await readdir(cwd)).not.toContain("sessions");
  const stub = cli(...args, "--stub");
  expect(stub.code).toBe(0);
  expect(stub.result.totals.dispatches).toBe(0);
});

test("dynamic children preflight all effective outer targets before the first prompt", async () => {
  const steps = {
    ...definition.steps,
    plan: { workflow: "$error('must not evaluate')" },
  };
  await writeFile(
    join(root, "audit.json"),
    JSON.stringify({ ...definition, steps }),
  );
  const rejected = cli(
    "run",
    "audit",
    "--input",
    "who=file",
    "--accept-edits",
    ...flags,
  );
  expect(rejected.code).toBe(1);
  expect(rejected.result.failure.code).toBe("mode_unavailable");
  expect(rejected.result.problems).toEqual([
    {
      path: "steps.plan.workflow",
      rule: "readonly-mode-unavailable",
      message: expect.stringContaining("(setting who) (peer, edits-off"),
    },
  ]);
  expect(rejected.result.totals.dispatches).toBe(0);
  expect(await readdir(cwd)).not.toContain("sessions");
});

test("checked continuation reports a running source without reporting a mode mismatch", async () => {
  const dispatcher = `wf-${randomUUID()}`;
  const source = await startSession("peer", cwd, dispatcher);
  try {
    await source.attach("fixture-session");
    const result = Bun.spawnSync(
      [
        "node",
        resolve(import.meta.dir, "../../src/cli.ts"),
        "dispatch",
        "--installed-only",
        "--session",
        source.id,
        "--dispatcher",
        dispatcher,
        "--request-id",
        "d0002",
        "--output",
        "json",
        "--no-accept-edits",
        "--no-allow",
        "--permission-mode",
        "deny",
        "--prompt",
        "Follow",
      ],
      {
        cwd,
        env: {
          ...process.env,
          ...noCaller,
          HOME: cwd,
          CODEX_THREAD_ID: "test",
          TAUBE_OFFLINE: "1",
          TAUBE_WORKFLOW_STEP: "follow",
          TAUBE_WORKFLOW_ATTEMPT_OWNER: `${dispatcher}/d0002`,
          TAUBE_WORKFLOW_MODE: "{}",
        },
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    const receipt = JSON.parse(result.stdout.toString());
    expect(receipt.error).toContain("requires a finished source runner");
    expect(receipt.promptDelivered).toBe(false);
    expect(receipt.failure).toBeUndefined();
  } finally {
    await source.finish("completed", 0);
  }
});

test("launcher resolution problems preserve authored paths and setting hints on validate and run", async () => {
  const steps = {
    ...definition.steps,
    followed: { continue: "review", prompt: "Follow" },
  };
  await writeFile(
    join(root, "audit.json"),
    JSON.stringify({ ...definition, steps }),
  );
  const args = [
    "audit",
    "--input",
    "who=file",
    "--set",
    `model=${resolvedSettings.model}`,
    "--set",
    `effort=${resolvedSettings.effort}`,
    "--set",
    "who=unknown-agent",
  ];
  const validate = cli("validate", ...args);
  const run = cli("run", ...args);
  expect(validate.code).toBe(2);
  expect(run.code).toBe(1);
  const expected = ["steps.review.agent", "steps.followed.continue"].map(
    (path) => ({
      path,
      rule: "target_unknown",
      message: expect.stringContaining("(setting who)"),
    }),
  );
  expect(validate.result.problems).toEqual(expected);
  expect(run.result).toMatchObject({
    failure: { code: "mode_unavailable" },
    problems: expected,
    totals: { dispatches: 0 },
  });
});

test("actual child dispatch confirms an opaque model ID and effort, with independent inputs and unchanged launch flags", async () => {
  for (const command of ["validate", "run"]) {
    const missing = cli(
      command,
      "audit",
      "--input",
      "who=file",
      "--set",
      "who=peer",
    );
    expect(missing.code).toBe(2);
    expect(missing.result.problems[0].path).toBe("steps.review.model");
  }
  expect(await readdir(root)).toEqual(["audit.json"]);
  const check = cli("validate", "audit", "--accept-edits", ...flags);
  expect(check.code).toBe(0);
  expect(check.result.warnings[0]).toContain("unverified");
  const run = cli(
    "run",
    "audit",
    "--input",
    "who=file",
    "--accept-edits",
    ...flags,
  );
  expect(run.code, JSON.stringify(run)).toBe(0);
  expect(JSON.parse(run.result.output.review)).toMatchObject({
    instruction: "Read file",
    selections: {
      model: resolvedSettings.model,
      effort: "high",
      mode: "acceptEdits",
    },
  });
  const manifest = JSON.parse(
    await readFile(join(run.result.journal, "run.json"), "utf8"),
  );
  expect(manifest.resolvedSettings).toEqual(resolvedSettings);
  expect(manifest.workflow).toEqual(definition);
  expect(manifest.inputs).toEqual({ who: "file" });
  expect(manifest.settings).toEqual({
    name: "audit",
    file: join(root, "audit.json"),
    edits: true,
    stub: false,
  });
  expect(JSON.stringify(cli("status", "--all").result)).not.toContain(
    resolvedSettings.model,
  );
});

test("unsupported and unconfirmed selections fail before prompting, and leave the workflow discoverable", async () => {
  for (const [key, value] of [
    ["model", "missing"],
    ["effort", "unsupported"],
    ["who", "silent"],
  ]) {
    const args = Object.entries({ ...resolvedSettings, [key]: value }).flatMap(
      ([k, v]) => ["--set", `${k}=${v}`],
    );
    const run = cli(
      "run",
      "audit",
      "--input",
      "who=file",
      "--accept-edits",
      ...args,
    );
    expect(run.code, JSON.stringify(run)).toBe(1);
    const field = key === "model" ? "model" : "effort";
    expect(run.result.error).toContain(
      `review.${field} on ${key === "who" ? "silent" : "peer"}`,
    );
    expect(run.result.error).toContain(`--set ${field}=`);
    const events = (
      await readFile(join(run.result.journal, "events.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const end = events.find((e) => e.type === "dispatch_finished");
    expect(end.data.promptDelivered).toBe(false);
    expect(end.data.failure.code).toBe(
      key === "model" ? "model_unavailable" : "effort_unavailable",
    );
  }
  expect(cli("list", "--json").result.workflows).toEqual([
    { name: "audit", description: "" },
  ]);
});

test("continue rejects damaged saved selections and restores the original overrides before any new dispatch", async () => {
  const id = `wf-${randomUUID()}`;
  const file = join(root, "audit.json");
  await createRun(
    id,
    {
      workflow: definition,
      inputs: { who: "saved" },
      resolvedSettings,
      cwd,
      limits: defaultLimits(),
      settings: { name: "audit", file, edits: true, stub: false },
      ownerDispatcher: null,
      caller: { source: "unknown", host: null, conversationId: null },
    },
    async (journal) =>
      commitOutcome(journal, {
        status: "interrupted",
        error: "interrupted",
        totals: { dispatches: 0, retries: 0, schemaRetries: 0, ms: 1 },
      }),
  );
  await writeFile(file, "{}");
  const path = join(root, id, "run.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  expect(cli("continue", id, "--set", "who=peer").code).toBe(1);
  for (const snapshot of [
    undefined,
    null,
    [],
    { ...resolvedSettings, effort: undefined },
    { ...resolvedSettings, model: 1 },
    { ...resolvedSettings, extra: "x" },
    { ...resolvedSettings, who: "unknown-agent" },
    { ...resolvedSettings, model: "bad\0id" },
  ]) {
    await writeFile(
      path,
      JSON.stringify({ ...manifest, resolvedSettings: snapshot }),
    );
    const rejected = cli("continue", id);
    expect(rejected.code, rejected.err).toBe(1);
    expect(rejected.result?.error ?? rejected.err).toMatch(
      /resolvedSettings|unknown-agent|steps.review.model/,
    );
    if (snapshot && "who" in snapshot && snapshot.who === "unknown-agent")
      expect(rejected.result.problems[0]).toMatchObject({
        path: "steps.review.agent",
        rule: "target_unknown",
      });
  }
  expect(await readdir(cwd)).not.toContain("sessions");
  await writeFile(path, JSON.stringify(manifest));
  const resumed = cli("continue", id);
  expect(resumed.code, resumed.err).toBe(0);
  expect(JSON.parse(resumed.result.output.review)).toMatchObject({
    instruction: "Read saved",
    selections: { model: resolvedSettings.model, effort: "high" },
  });
  expect(JSON.parse(await readFile(path, "utf8")).settings).toEqual(
    manifest.settings,
  );
});

test("workflow continue retains the explicit stub exemption and structural validation", async () => {
  const id = `wf-${randomUUID()}`;
  const workflow = {
    version: 1,
    steps: { review: { agent: "grok", model: "grok-4.7", prompt: "Read" } },
  };
  await createRun(
    id,
    {
      workflow,
      inputs: {},
      cwd,
      limits: defaultLimits(),
      settings: { edits: false, stub: true, stubReplies: {} },
      ownerDispatcher: null,
      caller: { source: "unknown", host: null, conversationId: null },
    },
    (journal) =>
      commitOutcome(journal, {
        status: "interrupted",
        error: "fixture",
        totals: { dispatches: 0, retries: 0, schemaRetries: 0, ms: 1 },
      }),
  );
  const continued = cli("continue", id);
  expect(continued.code, continued.err).toBe(0);
  expect(continued.result).toMatchObject({
    status: "completed",
    output: { review: "stub" },
    totals: { dispatches: 0 },
  });

  const filename = join(cwd, "bad.json");
  await writeFile(
    filename,
    JSON.stringify({
      ...workflow,
      steps: { review: { ...workflow.steps.review, prompt: "" } },
    }),
  );
  const invalid = cli("run", filename, "--stub");
  expect(invalid.code).toBe(2);
  expect(invalid.result.problems[0].path).toContain("steps.review.prompt");
});
