// biome-ignore-all lint/suspicious/noTemplateCurlyInString: workflow prompts use ${} placeholders.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Dispatch,
  type DispatchRequest,
  jsonCandidates,
  loadGraph,
  parseStrict,
  plan,
  readInputs,
  runWorkflow,
  schemaErrors,
  WorkflowError,
} from "../src/workflow.ts";
import { templateParts } from "../src/workflow-expr.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const findings = {
  type: "object",
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["severity"],
        properties: { severity: { enum: ["high", "low"] } },
      },
    },
  },
};
const high = '{"findings":[{"severity":"high"}]}';
const none = '{"findings":[]}';

/** A dispatcher that answers from a function and records every request. */
function fake(
  answer: (request: DispatchRequest, call: number) => string,
  transient = false,
) {
  const requests: DispatchRequest[] = [];
  const dispatch: Dispatch = async (request) => {
    requests.push(request);
    const sessionId = request.sessionId ?? `s${requests.length}`;
    const text = answer(request, requests.length);
    return text === "FAIL"
      ? {
          ok: false,
          text: "",
          sessionId: null,
          error: "adapter exited",
          transient,
        }
      : { ok: true, text, sessionId };
  };
  return { dispatch, requests };
}

async function problems(graph: unknown, options = {}) {
  try {
    await loadGraph(graph, options);
  } catch (error) {
    if (error instanceof WorkflowError) return error.problems;
    throw error;
  }
  return [];
}

const reviewFix = {
  version: 1,
  inputs: { issue: "number" },
  define: { open: "function($r) { [ $r.findings[severity != 'low'] ] }" },
  steps: {
    impl: { agent: "claude", prompt: "Implement issue #${$inputs.issue}." },
    rounds: {
      repeat: { max: 3, until: "$count($open($review)) = 0" },
      steps: {
        review: {
          agent: "codex",
          readOnly: true,
          continue: "review",
          prompt: "Review. Round ${$round}.",
          schema: findings,
        },
        fix: {
          when: "$count($open($review)) > 0",
          continue: "impl",
          prompt: "Fix: ${$json($open($review))}",
        },
      },
    },
  },
  output:
    "{ 'rounds': $rounds.count, 'approved': $rounds.done, 'open': $open($rounds.last.review) }",
};

test("the review and fix loop keeps both conversations", async () => {
  const program = await loadGraph(reviewFix);
  const { dispatch, requests } = fake(({ prompt }) =>
    prompt.startsWith("Review. Round 1")
      ? high
      : prompt.startsWith("Review")
        ? none
        : "ok",
  );
  const result = await runWorkflow(
    program,
    { issue: 7 },
    { dispatch, acceptEdits: true },
  );
  expect(result).toMatchObject({
    status: "completed",
    output: { rounds: 2, approved: true, open: [] },
    totals: { dispatches: 4 },
  });
  expect(requests.map((r) => [r.target, r.sessionId, r.acceptEdits])).toEqual([
    ["claude", undefined, true],
    ["codex", undefined, false],
    ["claude", "s1", true],
    ["codex", "s2", false],
  ]);
  expect(requests[2].prompt).toBe('Fix: [{"severity":"high"}]');
  // Only a dispatch that opens a conversation carries a request ID.
  expect(requests.map((r) => r.requestId)).toEqual([
    "d0001",
    "d0002",
    undefined,
    undefined,
  ]);
  expect(result.steps.map((s) => s.path)).toEqual(["impl", "rounds"]);
  expect(result.steps[1].steps?.map((s) => s.path)).toEqual([
    "rounds#1",
    "rounds#2",
  ]);
});

test("a loop that reaches max reports the open state", async () => {
  const program = await loadGraph(reviewFix);
  const { dispatch } = fake(({ prompt }) =>
    prompt.startsWith("Review") ? high : "ok",
  );
  const result = await runWorkflow(program, { issue: 7 }, { dispatch });
  expect(result.output).toEqual({
    rounds: 3,
    approved: false,
    open: [{ severity: "high" }],
  });
});

const verify = {
  version: 1,
  inputs: { claims: "json" },
  steps: {
    verify: {
      when: "$count($inputs.claims) > 0",
      repeat: {
        max: 3,
        state: {
          init: "{ 'open': [ $inputs.claims ], 'refuted': [], 'changed': true }",
          next: [
            "(",
            "  $no := $refute.ok[value.refuted].item.id;",
            "  {",
            "    'open': [ $state.open[$not(id in $no)] ],",
            "    'refuted': [ $append($state.refuted, $state.open[id in $no]) ],",
            "    'changed': $count($no) > 0",
            "  }",
            ")",
          ],
        },
        until: "$not($state.changed) or $count($state.open) = 0",
      },
      steps: {
        refute: {
          agent: "claude",
          readOnly: true,
          spread: "$state.open",
          prompt: "Refute claim ${$item.id}, round ${$round}",
          schema: {
            type: "object",
            required: ["refuted"],
            properties: { refuted: { type: "boolean" } },
          },
        },
      },
    },
  },
  output: "$exists($verify) ? $verify.state : 'nothing to do'",
};

test("loop state carries lists across rounds and joins on the item", async () => {
  const program = await loadGraph(verify);
  // Claim 2 falls in round 1, claim 3 in round 2, claim 1 survives.
  const { dispatch, requests } = fake(({ prompt }) =>
    JSON.stringify({
      refuted:
        prompt.startsWith("Refute claim 2, round 1") ||
        prompt.startsWith("Refute claim 3, round 2"),
    }),
  );
  const claims = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const events: Record<string, unknown>[] = [];
  const result = await runWorkflow(
    program,
    { claims },
    { dispatch, event: (e) => events.push(e) },
  );
  expect(result.output).toEqual({
    open: [{ id: 1 }],
    refuted: [{ id: 2 }, { id: 3 }],
    changed: false,
  });
  expect(requests).toHaveLength(6);
  expect(events.filter((e) => e.type === "state_changed")).toHaveLength(3);
  expect(events.at(-1)).toMatchObject({
    type: "run_finished",
    status: "completed",
  });

  const skipped = await runWorkflow(program, { claims: [] }, { dispatch });
  expect(skipped.output).toBe("nothing to do");
});

test("state.next must keep every key of init", async () => {
  const program = await loadGraph({
    version: 1,
    steps: {
      loop: {
        repeat: {
          max: 2,
          state: {
            init: "{ 'open': [1] }",
            next: "{ 'open': $state.open[$ > 5] }",
          },
        },
        steps: { t: { transform: "$round" } },
      },
    },
  });
  const result = await runWorkflow(
    program,
    {},
    { dispatch: fake(() => "").dispatch },
  );
  expect(result.error).toContain("loop: state.next dropped open");
});

test("a spread keeps every element with its item and fails unless all succeed", async () => {
  const graph = (minOk?: number) => ({
    version: 1,
    steps: {
      files: { transform: "['a.ts', 'b.ts', 'c.ts']" },
      reviews: {
        spread: "$files",
        agent: "codex",
        prompt: "Review ${$item} (${$index})",
        schema: findings,
        ...(minOk === undefined ? {} : { minOk }),
      },
      all: { transform: "[ $reviews.ok.value.findings[severity = 'high'] ]" },
    },
  });
  const answer = ({ prompt }: DispatchRequest) =>
    prompt.startsWith("Review b.ts")
      ? "FAIL"
      : prompt.startsWith("Review a.ts")
        ? high
        : none;

  const strict = await runWorkflow(
    await loadGraph(graph()),
    {},
    { dispatch: fake(answer).dispatch },
  );
  expect(strict.status).toBe("failed");
  expect(strict.error).toBe(
    "reviews: 1 of 3 elements failed, and 3 must succeed. First error, element 1: adapter exited",
  );

  const tolerant = await runWorkflow(
    await loadGraph(graph(2)),
    {},
    { dispatch: fake(answer).dispatch },
  );
  expect(tolerant.output).toMatchObject({
    reviews: {
      ok: [
        { index: 0, item: "a.ts", value: { findings: [{ severity: "high" }] } },
        { index: 2, item: "c.ts", value: { findings: [] } },
      ],
      errors: [{ index: 1, item: "b.ts", error: "adapter exited" }],
    },
    all: [{ severity: "high" }],
  });
  expect(tolerant.steps[1].steps?.map((s) => s.status)).toEqual([
    "completed",
    "failed",
    "completed",
  ]);
});

test("spread normalises one value and nothing, but not a skipped step", async () => {
  const run = async (spread: string) =>
    runWorkflow(
      await loadGraph({
        version: 1,
        steps: {
          list: { transform: "[{ 'n': 1 }, { 'n': 2 }]" },
          skipped: { when: "false", transform: "1" },
          per: { spread, agent: "codex", prompt: "Do ${$json($item)}" },
        },
        output: "$count($per.ok)",
      }),
      {},
      { dispatch: fake(() => "ok").dispatch },
    );
  expect((await run("$list[n = 1]")).output).toBe(1);
  expect((await run("$list[n = 9]")).output).toBe(0);
  expect((await run("$skipped")).error).toBe(
    "per: spread is empty and reads $skipped, which was skipped.",
  );
});

test("an empty value fails where it leaves an expression", async () => {
  const run = async (steps: Record<string, unknown>) =>
    (
      await runWorkflow(
        await loadGraph({ version: 1, steps }),
        {},
        {
          dispatch: fake(() => "ok").dispatch,
        },
      )
    ).error;
  expect(await run({ a: { transform: "[1, 2][$ > 5]" } })).toContain(
    "a: The result of the transform is empty. A filter that matches nothing",
  );
  expect(
    await run({
      a: { when: "false", transform: "1" },
      b: { agent: "codex", prompt: "Use ${$a}" },
    }),
  ).toBe("b: ${$a} is empty. It reads $a, which was skipped.");
  // Inside an expression a skipped step reads as empty.
  expect(
    await run({
      a: { when: "false", transform: "1" },
      b: { transform: "$exists($a) ? $a : 'fallback'" },
    }),
  ).toBeNull();
});

test("a reply that misses the schema is corrected in its conversation", async () => {
  const program = await loadGraph({
    version: 1,
    steps: { review: { agent: "codex", prompt: "Review", schema: findings } },
  });
  const { dispatch, requests } = fake((_request, call) =>
    call === 1
      ? "I found 5 issues."
      : call === 2
        ? 'Example: {"findings":[{"severity":"medium"}]}'
        : `Earlier I said {"findings":"x"}. Final: ${high}`,
  );
  const result = await runWorkflow(program, {}, { dispatch });
  expect(result.output).toEqual({
    review: { findings: [{ severity: "high" }] },
  });
  expect(result.totals).toMatchObject({ dispatches: 3, schemaRetries: 2 });
  expect(requests[1].sessionId).toBe("s1");
  expect(requests[1].prompt).toContain(
    "No JSON object or array found in the reply",
  );
  expect(requests[2].prompt).toContain(
    '$.findings[0].severity must be one of ["high","low"]',
  );
});

test("only an undelivered dispatch is sent again, with a new request ID", async () => {
  const program = await loadGraph({
    version: 1,
    steps: { a: { agent: "codex", prompt: "Work" } },
  });
  const flaky = fake((_request, call) => (call === 1 ? "FAIL" : "ok"), true);
  const retried = await runWorkflow(program, {}, { dispatch: flaky.dispatch });
  expect(retried.status).toBe("completed");
  expect(retried.steps[0]).toMatchObject({ dispatches: 2, retries: 1 });
  expect(retried.steps[0].error).toBeUndefined();
  expect(flaky.requests.map((r) => r.requestId)).toEqual(["d0001", "d0002"]);

  const delivered = fake(() => "FAIL", false);
  const failed = await runWorkflow(
    program,
    {},
    { dispatch: delivered.dispatch },
  );
  expect(failed.error).toBe("a: adapter exited");
  expect(delivered.requests).toHaveLength(1);
});

test("a limit fails the run, also inside a spread", async () => {
  const program = await loadGraph({
    version: 1,
    limits: { maxDispatches: 3, concurrency: 1 },
    steps: {
      per: {
        spread: "[1, 2, 3, 4, 5]",
        agent: "codex",
        prompt: "Do ${$item}",
        minOk: 0,
      },
    },
  });
  const { dispatch, requests } = fake(() => "ok");
  const events: Record<string, unknown>[] = [];
  const result = await runWorkflow(
    program,
    {},
    { dispatch, event: (e) => events.push(e) },
  );
  expect(result.status).toBe("failed");
  expect(result.error).toBe("limit_reached: maxDispatches (3)");
  expect(requests).toHaveLength(3);
  expect(events.some((e) => e.type === "limit_reached")).toBe(true);
  expect(events.at(-1)?.type).toBe("run_finished");
});

test("a planner step returns a sub-workflow that is checked when it runs", async () => {
  const program = await loadGraph({
    version: 1,
    limits: { maxDispatches: 4 },
    define: { up: "function($s) { $uppercase($s) }" },
    steps: {
      planner: {
        agent: "claude",
        readOnly: true,
        prompt: "Plan",
        schema: { type: "object", required: ["steps"] },
      },
      work: { workflow: "$planner" },
    },
    output: "$work",
  });
  const sub = (agent: string, extra = {}) =>
    JSON.stringify({
      steps: {
        part: { agent, prompt: "Part for ${$planner.steps.part.agent}" },
        loud: { transform: "$up($part)" },
      },
      ...extra,
    });
  const good = fake(({ prompt }) =>
    prompt.startsWith("Plan") ? sub("claude") : "done",
  );
  const result = await runWorkflow(
    program,
    {},
    { dispatch: good.dispatch, acceptEdits: true },
  );
  expect(result.output).toEqual({ part: "done", loud: "DONE" });
  // A sub-workflow from a read-only step cannot edit.
  expect(good.requests[1]).toMatchObject({
    prompt: "Part for claude",
    acceptEdits: false,
  });
  expect(result.steps[1].steps?.map((s) => s.path)).toEqual([
    "work/part",
    "work/loud",
  ]);

  const foreign = await runWorkflow(
    program,
    {},
    {
      dispatch: fake(({ prompt }) =>
        prompt.startsWith("Plan") ? sub("codex") : "done",
      ).dispatch,
    },
  );
  expect(foreign.error).toContain(
    "A sub-workflow uses only targets of the outer workflow: claude.",
  );
  const greedy = await runWorkflow(
    program,
    {},
    {
      dispatch: fake(({ prompt }) =>
        prompt.startsWith("Plan")
          ? sub("claude", { limits: { maxDispatches: 200 } })
          : "done",
      ).dispatch,
    },
  );
  expect(greedy.error).toContain("A sub-workflow has only steps and output");
});

test("plan reports every problem with a path and a rule", async () => {
  const found = await problems(
    {
      version: 1,
      inputs: { base: "string" },
      limits: { maxDispatches: 5000, nope: 1 },
      define: { bad: "function($x) { $x + $later }" },
      steps: {
        a: { agent: "codex", prompt: "Hi ${$inputs.bse} ${$missing}" },
        b: { transform: "$c + 1" },
        c: { transform: "$now()" },
        d: { prompt: "x", continue: "a", agent: "codex" },
        e: { agent: "codex", prompt: "x", continue: "e" },
        f: {
          agent: "gemini",
          prompt: "x",
          schema: { type: "strnig", pattern: "a" },
        },
        count: { transform: "1" },
        g: { agent: "codex", transform: "1" },
        h: { repeat: { max: 99 }, steps: { a: { transform: "1" } } },
        i: { agent: "codex", prompt: "bare ${review.x}" },
      },
      output: "$zzz",
    },
    { knownTarget: (name: string) => name === "codex" },
  );
  expect(found.map((p) => `${p.path} ${p.rule}`)).toEqual([
    "limits.maxDispatches limit-maximum",
    "limits.nope limit-name",
    "define.bad define-scope",
    "steps.a.prompt unknown-input",
    "steps.a.prompt unknown-name",
    "steps.b.transform unknown-name",
    "steps.c.transform removed-function",
    "steps.d.agent continue-inherits",
    "steps.e.continue continue",
    "steps.f.schema schema",
    "steps.f.schema schema",
    "steps.f.schema schema-root",
    "steps.f.agent target",
    "steps.count step-id",
    "steps.g.agent unknown-key",
    "steps.h.repeat.max repeat-max",
    "steps.h.steps.a duplicate-id",
    "steps.i.prompt bare-name",
    "output unknown-name",
  ]);
  expect(found[5].message).toBe(
    "Reads $c, which is not in scope here. In scope: $inputs, $a.",
  );
  // A predicate on a parenthesised expression is part of the scope check.
  const program = await loadGraph({
    version: 1,
    steps: {
      n: { transform: "1" },
      a: { transform: "[ ([1, 2, 3])[$ > $n] ]" },
    },
  });
  expect(program.exprs.get("[ ([1, 2, 3])[$ > $n] ]")?.refs).toEqual(["n"]);
  expect(await problems({ steps: { a: { transform: "1" } } })).toMatchObject([
    { path: "version", rule: "version" },
  ]);
});

test("plan rejects what would fail or hang only at run time", async () => {
  const rules = async (graph: Record<string, unknown>) =>
    (await problems({ version: 1, ...graph })).map(
      (p) => `${p.path} ${p.rule}`,
    );
  expect(
    await rules({
      define: { f: "( $g := function($n){ $g($n + 1) }; $g(0) )" },
      steps: { a: { transform: "1" } },
    }),
  ).toEqual(["define.f define-function"]);
  expect(
    await rules({
      inputs: { n: { type: "number", default: "x" } },
      limits: { stepTimeout: 0 },
      steps: {
        a: { transform: "$round" },
        b: { when: "a = 1", transform: "$count(a.findings)" },
      },
    }),
  ).toEqual([
    "inputs.n input-default",
    "limits.stepTimeout limit-value",
    "steps.a.transform unknown-name",
    "steps.b.when bare-name",
    "steps.b.transform bare-name",
  ]);
});

test("only the last top-level JSON value of a reply counts", async () => {
  const program = await loadGraph({
    version: 1,
    limits: { schemaRetries: 0 },
    steps: { review: { agent: "codex", prompt: "Review", schema: findings } },
  });
  const reply = `The format is ${none} for a clean file. My answer: {"findings":[{"severity":"critical"}]}`;
  const result = await runWorkflow(
    program,
    {},
    { dispatch: fake(() => reply).dispatch },
  );
  expect(result.error).toContain(
    '$.findings[0].severity must be one of ["high","low"]',
  );
  expect(jsonCandidates(`{ example: ${none} } I could not finish.`)).toEqual(
    [],
  );
  expect(jsonCandidates(`${"see [a](b) ".repeat(3000)}${high}`)).toEqual([
    JSON.parse(high),
  ]);
  const started = Date.now();
  expect(jsonCandidates("[ x ".repeat(250_000))).toEqual([]);
  expect(Date.now() - started).toBeLessThan(2000);
});

test("loop state is bounded and an inner loop sees the outer state", async () => {
  const run = async (steps: Record<string, unknown>) =>
    runWorkflow(
      await loadGraph({ version: 1, steps }),
      {},
      {
        dispatch: fake(() => "").dispatch,
      },
    );
  const grown = await run({
    l: {
      repeat: {
        max: 5,
        state: {
          init: "{ 's': $pad('x', 400000) }",
          next: "{ 's': $state.s & $state.s }",
        },
      },
      steps: { t: { transform: "$round" } },
    },
  });
  expect(grown.error).toContain("the bound is 1048576");
  const nested = await run({
    l: {
      repeat: { max: 1, state: { init: "{ 'v': 7 }" } },
      steps: {
        m: { repeat: { max: 1 }, steps: { t: { transform: "$state.v" } } },
      },
    },
  });
  expect(nested.output).toMatchObject({
    l: { last: { m: { last: { t: 7 } } } },
  });
});

test("plan lists steps and the dispatch bound", async () => {
  const described = plan(await loadGraph(reviewFix));
  // impl 2, review (1 + 1) * (1 + 2) = 6 and fix 2, times 3 rounds.
  expect(described).toMatchObject({
    ok: true,
    targets: ["claude", "codex"],
    dispatchBound: 26,
    warnings: [],
  });
  expect(described.steps).toMatchObject([
    { id: "impl", kind: "agent", agent: "claude", schema: false },
    {
      id: "rounds",
      kind: "loop",
      max: 3,
      steps: [
        { id: "review", continue: "review", readOnly: true, schema: true },
        { id: "fix", continue: "impl", when: "$count($open($review)) > 0" },
      ],
    },
  ]);
});

test("expressions are bounded and cannot reach the host", async () => {
  const run = async (transform: string) =>
    (
      await runWorkflow(
        await loadGraph({ version: 1, steps: { a: { transform } } }),
        {},
        {
          dispatch: fake(() => "").dispatch,
        },
      )
    ).error;
  expect(await run("(function($f){$f($f)})(function($f){$f($f)})")).toBe(
    "a: The expression took longer than 1 s.",
  );
  expect(await run("1/0")).toBe("a: The result is not a finite number.");
  expect(await run("$string.constructor")).toContain("is empty");
  expect(await run("function($x){$x}")).toBe(
    "a: The result is a function, not a value.",
  );
  // The evaluator recovers after a restart.
  const program = await loadGraph({
    version: 1,
    steps: {
      slow: { when: "false", transform: "1" },
      ok: { transform: "$sum([1, 2, 3])" },
    },
  });
  expect(
    (await runWorkflow(program, {}, { dispatch: fake(() => "").dispatch }))
      .output,
  ).toEqual({ ok: 6 });
});

test("a stub run exercises the control flow without a dispatch", async () => {
  const program = await loadGraph(reviewFix);
  const { dispatch, requests } = fake(() => "never");
  const empty = await runWorkflow(
    program,
    { issue: 1 },
    { dispatch, stub: true },
  );
  expect(empty.output).toEqual({ rounds: 1, approved: true, open: [] });
  const stubbed = await runWorkflow(
    program,
    { issue: 1 },
    {
      dispatch,
      stub: { review: { findings: [{ severity: "high" }] } },
    },
  );
  expect(stubbed.output).toMatchObject({ rounds: 3, approved: false });
  expect(requests).toHaveLength(0);
});

test("an abort interrupts the run", async () => {
  const program = await loadGraph({
    version: 1,
    steps: { a: { agent: "codex", prompt: "Work" }, b: { transform: "1" } },
  });
  const abort = new AbortController();
  const dispatch: Dispatch = async ({ signal }) => {
    abort.abort();
    return {
      ok: !signal.aborted,
      text: "",
      sessionId: null,
      error: "interrupted",
    };
  };
  const result = await runWorkflow(
    program,
    {},
    { dispatch, signal: abort.signal },
  );
  expect(result).toMatchObject({ status: "interrupted", error: "interrupted" });
  expect(result.steps).toHaveLength(1);
});

test("inputs, strict JSON, templates, schemas and extraction", () => {
  const graph = {
    inputs: {
      s: { type: "string" },
      n: { type: "number", default: 3 },
      j: { type: "json" },
    },
  } as never;
  expect(readInputs(graph, ["s=a=b", 'j={"k":[1]}'])).toEqual({
    s: "a=b",
    n: 3,
    j: { k: [1] },
  });
  expect(() => readInputs(graph, ["s=a", "j={bad"])).toThrow(
    "--input j needs valid JSON",
  );
  expect(() => readInputs(graph, ["s=a", "j=1", "n=1e999"])).toThrow(
    "--input n needs a number",
  );
  expect(() => readInputs(graph, ["s=a", "s=b", "j=1"])).toThrow(
    "--input s is given twice.",
  );
  expect(() => readInputs(graph, ["x=1"])).toThrow(
    "--input x is not a declared input.",
  );
  expect(() => readInputs(graph, ["s=a"])).toThrow("Missing --input for j.");

  expect(() => parseStrict('{"a":1,"a":2}')).toThrow('Duplicate key "a"');
  expect(parseStrict('{"__proto__":{"x":1},"b":[true,null,-1.5e2]}')).toEqual(
    JSON.parse('{"__proto__":{"x":1},"b":[true,null,-150]}'),
  );

  expect(templateParts("a ${ $x & '}' } b $${c} ${ {'k': \"{\"} }")).toEqual([
    "a ",
    { source: " $x & '}' " },
    " b ${c} ",
    { source: " {'k': \"{\"} " },
    "",
  ]);

  expect(
    schemaErrors(
      { n: 3, s: "b" },
      {
        type: "object",
        properties: { n: { type: "number", minimum: 5 }, s: { const: "a" } },
        additionalProperties: false,
      },
    ),
  ).toEqual(["$.n must be at least 5", '$.s must be "a"']);
  expect(
    jsonCandidates('I think {maybe} this: {"n":5} and [1,2] then {"n":"x {"}'),
  ).toEqual([{ n: 5 }, [1, 2], { n: "x {" }]);
  expect(jsonCandidates("I found 5 issues")).toEqual([]);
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

function startCli(args: string[], input: string) {
  return Bun.spawn(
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
        TAUBE_WORKFLOW_DEPTH: undefined,
      },
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

async function runCli(args: string[], input = "") {
  const child = startCli(args, input);
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

const listAndReview = {
  version: 1,
  inputs: { name: "string" },
  steps: {
    list: {
      agent: "codex",
      prompt: 'SAY:{"findings":[{"severity":"high"},{"severity":"low"}]}',
      schema: findings,
    },
    reviews: {
      spread: "$list.findings",
      agent: "codex",
      prompt: "SAY:${$inputs.name} has no opinion on ${$item.severity}",
      schema: findings,
    },
  },
  output: "$count($reviews.ok)",
};

test("workflow run dispatches steps, corrects by follow-up and writes a journal", async () => {
  const { out, err, code } = await runCli(
    ["workflow", "run", "-", "--input", "name=Ada"],
    JSON.stringify(listAndReview),
  );
  expect(err).toContain("taube: workflow reviews[1] schema correction 1");
  expect(code).toBe(0);
  const result = JSON.parse(out);
  expect(result).toMatchObject({
    status: "completed",
    output: 2,
    error: null,
    totals: { dispatches: 5, schemaRetries: 2 },
  });
  expect(JSON.stringify(result)).not.toContain("no opinion");
  expect((await stat(result.journal)).mode & 0o777).toBe(0o700);
  expect((await stat(join(result.journal, "events.jsonl"))).mode & 0o777).toBe(
    0o600,
  );
  const events = (await readFile(join(result.journal, "events.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events[0].type).toBe("run_started");
  expect(events.at(-1).type).toBe("run_finished");
  expect(events.find((e) => e.type === "dispatch_started").prompt).toContain(
    "SAY:",
  );

  const tail = await runCli([
    "workflow",
    "journal",
    result.runId,
    "--tail",
    "1",
  ]);
  expect(JSON.parse(tail.out)).toMatchObject({
    total: events.length,
    events: [{ type: "run_finished" }],
  });
  const status = await runCli(["workflow", "status", result.runId, "--values"]);
  expect(JSON.parse(status.out)).toMatchObject({
    status: "completed",
    values: { "reviews[0]": { findings: [] } },
  });
  // Every dispatch is a session of the run's dispatcher.
  const listed = await runCli(["sessions", "--dispatcher", result.runId]);
  expect(JSON.parse(listed.out).sessions).toHaveLength(5);
});

test("every outcome prints one JSON document", async () => {
  const bad = await runCli(
    ["workflow", "validate", "-"],
    JSON.stringify({
      version: 1,
      steps: { a: { agent: "gemini", prompt: "x" } },
    }),
  );
  expect(bad.code).toBe(2);
  expect(JSON.parse(bad.out)).toMatchObject({
    runId: null,
    ok: false,
    problems: [{ path: "steps.a.agent", rule: "target" }],
  });
  const input = await runCli(
    ["workflow", "run", "-"],
    JSON.stringify(listAndReview),
  );
  expect(input.code).toBe(2);
  expect(JSON.parse(input.out).error).toBe("Missing --input for name.");
  const caller = await runCli(
    ["workflow", "run", "-", "--permission-mode", "caller"],
    JSON.stringify(listAndReview),
  );
  expect(JSON.parse(caller.out).error).toContain("Use --accept-edits");
  const stub = await runCli(
    ["workflow", "run", "-", "--input", "name=Ada", "--stub"],
    JSON.stringify(listAndReview),
  );
  expect(JSON.parse(stub.out)).toMatchObject({
    status: "completed",
    output: 0,
  });
});

test("a signal stops the dispatch and reports an interrupted run", async () => {
  const child = startCli(
    ["workflow", "run", "-"],
    JSON.stringify({
      version: 1,
      steps: { a: { agent: "codex", prompt: "HOLD" }, b: { transform: "1" } },
    }),
  );
  const reader = child.stderr.getReader();
  let seen = "";
  while (!seen.includes("a started")) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += new TextDecoder().decode(value);
  }
  await Bun.sleep(1500);
  child.kill("SIGINT");
  const [out, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  expect(code).toBe(130);
  const result = JSON.parse(out);
  expect(result).toMatchObject({
    status: "interrupted",
    totals: { dispatches: 1 },
  });
  const status = await runCli(["workflow", "status", result.runId]);
  expect(JSON.parse(status.out).status).toBe("interrupted");
  const listed = await runCli([
    "sessions",
    "--dispatcher",
    result.runId,
    "--status",
    "running",
  ]);
  expect(JSON.parse(listed.out).sessions).toHaveLength(0);
});
