// biome-ignore-all lint/suspicious/noTemplateCurlyInString: workflow prompts use ${} placeholders.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Dispatch,
  type DispatchRequest,
  extractJson,
  loadGraph,
  plan,
  runWorkflow,
  schemaErrors,
  WorkflowError,
} from "../src/workflow.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const findings = {
  type: "object",
  required: ["findings"],
  properties: { findings: { type: "array", items: { type: "string" } } },
};

/** A dispatcher that answers from a function and records every request. */
function fake(answer: (request: DispatchRequest, call: number) => string) {
  const requests: DispatchRequest[] = [];
  const sessions = new Map<string, string>();
  const dispatch: Dispatch = async (request) => {
    requests.push(request);
    const sessionId = request.sessionId ?? `s${requests.length}`;
    sessions.set(sessionId, request.target);
    const text = answer(request, requests.length);
    return text === "FAIL"
      ? { ok: false, text: "", sessionId, error: "adapter crashed" }
      : { ok: true, text, sessionId };
  };
  return { dispatch, requests };
}

async function problems(graph: unknown) {
  try {
    await loadGraph(graph);
  } catch (error) {
    if (error instanceof WorkflowError) return error.problems;
    throw error;
  }
  return [];
}

for (const expr of ["js", "jsonata"] as const) {
  const count =
    expr === "js" ? "review.findings.length" : "$count(review.findings)";
  const flat =
    expr === "js"
      ? "reviews.flatMap((r) => r.findings ?? [])"
      : "[reviews.findings]";

  test(`${expr}: spread, join and branch pass typed values on`, async () => {
    const program = await loadGraph({
      expr,
      inputs: { base: "string" },
      steps: {
        files: {
          transform: expr === "js" ? "['a.ts', 'b.ts']" : "['a.ts', 'b.ts']",
        },
        reviews: {
          spread: "files",
          agent: "codex",
          prompt: "Review ${item} against ${inputs.base}",
          output: findings,
        },
        all: { transform: flat },
        fix: {
          when: expr === "js" ? "all.length > 0" : "$count(all) > 0",
          agent: "claude",
          prompt: expr === "js" ? "Fix ${json(all)}" : "Fix ${$string(all)}",
        },
        skipped: {
          when: expr === "js" ? "all.length > 5" : "$count(all) > 5",
          agent: "claude",
          prompt: "never",
        },
      },
    });
    const { dispatch, requests } = fake(({ prompt }) =>
      prompt.startsWith("Review a.ts")
        ? 'Here you go:\n```json\n{"findings":["bug in a"]}\n```'
        : prompt.startsWith("Review")
          ? '{"findings":[]}'
          : "fixed",
    );
    const result = await runWorkflow(program, { base: "main" }, { dispatch });
    expect(result.status).toBe("completed");
    expect(result.output).toEqual({
      files: ["a.ts", "b.ts"],
      reviews: [{ findings: ["bug in a"] }, { findings: [] }],
      all: ["bug in a"],
      fix: "fixed",
      skipped: null,
    });
    expect(requests.map((request) => request.prompt.split("\n")[0])).toEqual([
      "Review a.ts against main",
      "Review b.ts against main",
      'Fix ["bug in a"]',
    ]);
    expect(result.steps.skipped.status).toBe("skipped");
  });

  test(`${expr}: repeat runs fix rounds in the kept sessions`, async () => {
    const program = await loadGraph({
      expr,
      steps: {
        impl: { agent: "claude", prompt: "Implement" },
        rounds: {
          repeat: {
            max: 3,
            until: `${count} = 0`.replace("=", expr === "js" ? "==" : "="),
          },
          steps: {
            review: {
              agent: "codex",
              session: "keep",
              prompt: "Review round ${round}",
              output: findings,
            },
            fix: {
              when: `${count} > 0`,
              agent: "claude",
              session: "impl",
              prompt: "Fix",
            },
          },
        },
      },
      output: "rounds",
    });
    const { dispatch, requests } = fake(({ prompt }) =>
      prompt.startsWith("Review round 1")
        ? '{"findings":["x"]}'
        : prompt.startsWith("Review")
          ? '{"findings":[]}'
          : "ok",
    );
    const result = await runWorkflow(program, {}, { dispatch });
    expect(result.output).toEqual({
      count: 2,
      done: true,
      last: { review: { findings: [] }, fix: null },
    });
    // impl s1, review s2, fix follows impl, second review follows the first.
    expect(requests.map((request) => request.sessionId)).toEqual([
      undefined,
      undefined,
      "s1",
      "s2",
    ]);
  });
}

test("repeat stops at max and reports the open state", async () => {
  const program = await loadGraph({
    steps: {
      rounds: {
        repeat: { max: 2, until: "review.findings.length == 0" },
        steps: {
          review: { agent: "codex", prompt: "Review", output: findings },
        },
      },
    },
  });
  const { dispatch } = fake(() => '{"findings":["still"]}');
  const result = await runWorkflow(program, {}, { dispatch });
  expect(result.status).toBe("completed");
  expect(result.output).toEqual({
    rounds: {
      count: 2,
      done: false,
      last: { review: { findings: ["still"] } },
    },
  });
});

test("a reply that misses the schema gets a correction in its session", async () => {
  const program = await loadGraph({
    steps: { review: { agent: "codex", prompt: "Review", output: findings } },
  });
  const { dispatch, requests } = fake((_request, call) =>
    call === 1
      ? "No findings."
      : call === 2
        ? '{"findings":"none"}'
        : '{"findings":[]}',
  );
  const result = await runWorkflow(program, {}, { dispatch });
  expect(result.steps.review).toMatchObject({
    status: "completed",
    output: { findings: [] },
    dispatches: 3,
    schemaRetries: 2,
  });
  expect(requests[1].sessionId).toBe("s1");
  expect(requests[1].prompt).toContain("The reply contains no JSON value.");
  expect(requests[2].prompt).toContain("$.findings must be array, got string");
});

test("the step fails when the corrections run out", async () => {
  const program = await loadGraph({
    limits: { schemaRetries: 1 },
    steps: { review: { agent: "codex", prompt: "Review", output: findings } },
  });
  const { dispatch, requests } = fake(() => "prose");
  const result = await runWorkflow(program, {}, { dispatch });
  expect(result.status).toBe("failed");
  expect(requests).toHaveLength(2);
  expect(result.error).toContain("review: Reply does not match");
});

test("a failed dispatch is retried once, then a spread keeps an error marker", async () => {
  const program = await loadGraph({
    steps: {
      reviews: {
        spread: "['a', 'b']",
        agent: "codex",
        prompt: "Review ${item}",
      },
      after: { transform: "reviews.filter((r) => r.error).length" },
    },
  });
  const seen = new Set<string>();
  const { dispatch, requests } = fake(({ prompt }) => {
    if (prompt === "Review b") return "FAIL";
    if (seen.has(prompt)) return "second try";
    seen.add(prompt);
    return "FAIL";
  });
  const result = await runWorkflow(program, {}, { dispatch });
  expect(result.output).toEqual({
    reviews: ["second try", { error: "adapter crashed" }],
    after: 1,
  });
  expect(requests).toHaveLength(4);
  expect(result.steps["reviews[1]"]).toMatchObject({
    status: "failed",
    retries: 1,
  });
});

test("the dispatch limit ends the workflow", async () => {
  const program = await loadGraph({
    limits: { maxDispatches: 2 },
    steps: {
      rounds: {
        repeat: { max: 5, until: "false" },
        steps: { work: { agent: "codex", prompt: "Work" } },
      },
    },
  });
  const { dispatch, requests } = fake(() => "ok");
  const result = await runWorkflow(program, {}, { dispatch });
  expect(result.status).toBe("failed");
  expect(requests).toHaveLength(2);
  expect(result.error).toContain("limit of 2 dispatches");
});

test("a planner step returns a sub-workflow that shares the limits", async () => {
  const program = await loadGraph({
    limits: { maxDispatches: 3 },
    steps: {
      planner: {
        agent: "claude",
        prompt: "Plan",
        output: { type: "object", required: ["steps"] },
      },
      work: { workflow: "planner" },
    },
    output: "work",
  });
  const sub = {
    steps: {
      a: { agent: "codex", prompt: "Part A for ${planner.steps.a.agent}" },
      b: { transform: "a.toUpperCase()" },
    },
  };
  const { dispatch, requests } = fake(({ prompt }) =>
    prompt.startsWith("Plan") ? JSON.stringify(sub) : "done",
  );
  const result = await runWorkflow(program, {}, { dispatch });
  expect(result.output).toEqual({ a: "done", b: "DONE" });
  expect(requests[1].prompt).toBe("Part A for codex");
  expect(Object.keys(result.steps)).toEqual([
    "planner",
    "work/a",
    "work/b",
    "work",
  ]);
});

test("validation reports every problem before the first dispatch", async () => {
  expect(
    await problems({
      steps: {
        a: { agent: "codex", prompt: "Hi ${", extra: 1 },
        b: { transform: "a +" },
        c: { agent: "claude", prompt: "x", session: "a" },
        d: { agent: "codex", prompt: "x", session: "zzz" },
        e: {
          repeat: { max: 99, until: "true" },
          steps: { a: { transform: "1" } },
        },
        item: { transform: "1" },
        f: { agent: "codex", transform: "1" },
      },
    }),
  ).toEqual([
    { path: "steps.a.extra", message: "Unknown property for a agent step." },
    { path: "steps.a.prompt", message: "Unclosed ${ in prompt." },
    {
      path: "steps.b.transform",
      message: expect.stringContaining("Invalid expression"),
    },
    { path: "steps.c.session", message: "Step a runs on codex." },
    {
      path: "steps.d.session",
      message: 'Use "keep" or the ID of an earlier agent step without spread.',
    },
    { path: "steps.e.repeat.max", message: "At most 20 rounds." },
    { path: "steps.e.steps.a", message: "Step IDs are unique in a workflow." },
    {
      path: "steps.item",
      message: "Step IDs are identifiers and not reserved names.",
    },
    {
      path: "steps.f",
      message: "Needs exactly one of agent, transform, repeat, workflow.",
    },
  ]);
});

test("jsonata names an unknown reference before the run, js at run time", async () => {
  const steps = {
    a: { transform: "1" },
    b: { transform: "a + missing.value" },
  };
  expect(await problems({ expr: "jsonata", steps })).toEqual([
    {
      path: "steps.b.transform",
      message: "Reads missing, which no earlier step provides.",
    },
  ]);
  const { dispatch } = fake(() => "");
  const result = await runWorkflow(
    await loadGraph({ steps }),
    {},
    { dispatch },
  );
  expect(result.error).toBe("b: missing is not defined");
});

test("a js expression cannot reach the host", async () => {
  const run = async (transform: string) =>
    (
      await runWorkflow(
        await loadGraph({ steps: { a: { transform } } }),
        {},
        { dispatch: fake(() => "").dispatch },
      )
    ).error;
  expect(await run("process.exit(1)")).toBe("a: process is not defined");
  expect(await run("require('node:fs')")).toBe("a: require is not defined");
  expect(await run("(() => { for (;;); })()")).toContain("timed out");
  expect(await run("Function('return process')()")).toContain("a: ");
});

test("plan lists the steps for approval", async () => {
  const program = await loadGraph({
    steps: {
      impl: { agent: "claude", prompt: "Implement" },
      rounds: {
        repeat: { max: 3, until: "true" },
        steps: {
          review: { agent: "codex", prompt: "Review", output: findings },
        },
      },
    },
  });
  expect(plan(program).steps).toEqual([
    { id: "impl", kind: "agent", agent: "claude", schema: false },
    {
      id: "rounds",
      kind: "repeat",
      max: 3,
      until: "true",
      steps: [{ id: "review", kind: "agent", agent: "codex", schema: true }],
    },
  ]);
});

test("schema checks and JSON extraction", () => {
  expect(schemaErrors({ findings: [1] }, findings)).toEqual([
    "$.findings[0] must be string, got integer",
  ]);
  expect(schemaErrors({}, findings)).toEqual(["$.findings is required"]);
  expect(schemaErrors(3, { type: "number" })).toEqual([]);
  expect(extractJson('Sure: {"a":[1]} done')).toEqual({ value: { a: [1] } });
  expect(extractJson("nothing here")).toBeUndefined();
});

// End to end through the CLI and a local ACP peer.
const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/workflow-agent.ts");
const node = Bun.which("node") ?? "node";
let home: string;
let workspace: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-workflow-"));
  workspace = join(home, "workspace");
  await mkdir(workspace);
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({ agents: { codex: { argv: [process.execPath, peer] } } }),
  );
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function runCli(args: string[], input: string) {
  const child = Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      ...args,
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        HOME: home,
        LOSOFT_TAUBE_HOME: join(home, "state"),
      },
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

test("workflow run dispatches steps and corrects a reply by follow-up", async () => {
  const workflow = {
    inputs: { name: "string" },
    steps: {
      list: {
        agent: "codex",
        prompt: 'SAY:{"findings":["a.ts","b.ts"]}',
        output: findings,
      },
      reviews: {
        spread: "list.findings",
        agent: "codex",
        prompt: "SAY:${inputs.name} has no opinion on ${item}",
        output: findings,
      },
    },
    output: "reviews.length",
  };
  const { out, err, code } = await runCli(
    ["workflow", "run", "-", "--input", "name=Ada"],
    JSON.stringify(workflow),
  );
  expect(err).toContain("taube: workflow reviews[1] schema retry 1");
  expect(code).toBe(0);
  const result = JSON.parse(out);
  expect(result).toMatchObject({
    status: "completed",
    output: 2,
    dispatches: 5,
  });
  expect(result.steps["reviews[0]"]).toMatchObject({
    output: { findings: [] },
    schemaRetries: 1,
  });
  const journal = JSON.parse(await readFile(result.journal, "utf8"));
  expect(journal.steps.list.sessionId).toBe(result.steps.list.sessionId);
  // Every step is a session of the run's dispatcher.
  const listed = await runCli(["sessions", "--dispatcher", result.runId], "");
  expect(JSON.parse(listed.out).sessions).toHaveLength(5);
});

test("workflow plan prints problems as JSON and exits 1", async () => {
  const { out, code } = await runCli(
    ["workflow", "plan", "-"],
    JSON.stringify({ steps: { a: { transform: "1 +" } } }),
  );
  expect(code).toBe(1);
  expect(JSON.parse(out)).toMatchObject({
    ok: false,
    problems: [{ path: "steps.a.transform" }],
  });
});
