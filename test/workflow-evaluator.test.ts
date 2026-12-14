import { afterEach, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { WorkflowEvaluator } from "../src/workflow-evaluator.ts";
import { compileExpression } from "../src/workflow-expression.ts";
import { validateWorkflow } from "../src/workflow-validate.ts";
import {
  asJson,
  type Boundary,
  spreadBytes,
  valueBytes,
} from "../src/workflow-value.ts";
import { scaled } from "./fixtures/timeouts.ts";

let run: WorkflowEvaluator | undefined;
afterEach(async () => {
  await run?.close();
});
function evaluator(...sources: string[]) {
  run = new WorkflowEvaluator(
    new Map(sources.map((source) => [source, compileExpression(source)])),
    {},
    new AbortController().signal,
  );
  return run;
}
test("consumes validated identities, lexical reads and ordered defines", async () => {
  const define = {
    inc: "function($x){$x+1}",
    twice: "function($x){$inc($inc($x))}",
  };
  const source = "$twice($inputs.n)";
  const flow = await validateWorkflow(
    JSON.stringify({
      version: 1,
      define,
      inputs: { n: "number" },
      steps: { a: { transform: source } },
    }),
    ".",
    ["n=4"],
  );
  expect(flow.result.ok).toBe(true);
  run = new WorkflowEvaluator(
    flow.expressions,
    define,
    new AbortController().signal,
  );
  const values = {
    inputs: asJson(flow.inputs),
    get unused(): never {
      throw Error("unreferenced binding");
    },
  };
  expect(await run.evaluate(source, "transform", values)).toBe(6);
});

test("empty, skipped, guard truth and list normalization at each boundary", async () => {
  const src = "$step";
  const list = "[$step[active]]";
  const count = "$count($step)";
  const e = evaluator(src, list, count);
  const skipped = new Set(["step", "unrelated"]);
  for (const boundary of [
    "placeholder",
    "transform",
    "state.init",
    "state.next",
    "output",
  ] as const) {
    await assert.rejects(
      e.evaluate(src, boundary, {}),
      new RegExp(`Empty ${boundary}`),
    );
    await assert.rejects(
      e.evaluate(src, boundary, {}, skipped),
      /skipped: step\.$/,
    );
  }
  for (const boundary of ["when", "until"] as const) {
    for (const step of [false, null, 0, "", [], {}, [false, null]])
      expect(await e.evaluate(src, boundary, { step })).toBe(false);
    expect(await e.evaluate(src, boundary, {}, skipped)).toBe(false);
    expect(await e.evaluate(src, boundary, { step: [1] })).toBe(true);
  }
  expect(await e.evaluate(count, "transform", {}, skipped)).toBe(0);
  expect(await e.evaluate(src, "spread", {})).toEqual([]);
  await assert.rejects(e.evaluate(src, "spread", {}, skipped), /skipped: step/);
  expect(await e.evaluate(src, "spread", { step: null })).toEqual([null]);
  expect(await e.evaluate(src, "spread", { step: [1, 2] })).toEqual([1, 2]);
  for (const step of [
    [],
    [{ active: true }],
    [{ active: true }, { active: true }],
  ])
    expect(await e.evaluate(list, "output", { step })).toEqual(step);
});

test(
  "serialized UTF-8 limits include JSON syntax before guard coercion or delivery",
  async () => {
    const e = evaluator("$x");
    for (const boundary of [
      "when",
      "until",
      "placeholder",
      "transform",
      "state.init",
      "state.next",
      "output",
      "spread",
    ] satisfies Boundary[]) {
      const spread = boundary === "spread";
      const limit = spread ? spreadBytes : valueBytes;
      const x = "é".repeat((limit - (spread ? 4 : 2)) / 2);
      expect(await e.evaluate("$x", boundary, { x })).toBeDefined();
      await assert.rejects(
        e.evaluate("$x", boundary, { x: `${x}a` }),
        new RegExp(String(limit)),
      );
    }
  },
  scaled(30_000),
);

test("helper and placeholder results retain JSON semantics", async () => {
  const e = evaluator("$json($x)", "$chunk($x,$n)", "$x");
  expect(await e.evaluate("$x", "placeholder", { x: { a: 1 } })).toBe(
    '{"a":1}',
  );
  expect(await e.evaluate("$x", "placeholder", { x: "text" })).toBe("text");
  expect(await e.evaluate("$json($x)", "transform", { x: "text" })).toBe(
    '"text"',
  );
  for (const [x, expected] of [
    [4, [[4]]],
    [
      [1, 2, 3],
      [[1, 2], [3]],
    ],
    [[], []],
  ] satisfies [number | number[], number[][]][]) {
    expect(
      await e.evaluate("$chunk($x,$n)", "transform", {
        x,
        n: 2,
      }),
    ).toEqual(expected);
  }
  for (const n of [0, -1, 1.5, "2"])
    await assert.rejects(
      e.evaluate("$chunk($x,$n)", "transform", { x: 1, n }),
      /positive integer/,
    );
});
test.each([
  "kind",
  "constructor",
  "prototype",
  "__proto__",
  "_jsonata_function",
  "_jsonata_lambda",
])(
  "preserves the own JSON data field %s in transforms and outputs",
  async (key) => {
    const source = "$x";
    const flow = await validateWorkflow(
      JSON.stringify({
        version: 1,
        steps: { x: { transform: "null" }, y: { transform: source } },
        output: source,
      }),
      ".",
    );
    expect(flow.result.ok).toBe(true);
    run = new WorkflowEvaluator(
      flow.expressions,
      {},
      new AbortController().signal,
    );
    const x = JSON.parse(
      JSON.stringify({
        [key]: key.startsWith("_jsonata_") ? true : "plain data",
      }),
    );
    expect(Object.getPrototypeOf(x)).toBe(Object.prototype);
    for (const boundary of ["output", "transform"] as const) {
      const result = await run.evaluate(source, boundary, { x });
      assert.deepStrictEqual(result, x);
    }
  },
);

test.each([
  ["$chunk([$x[a=1]],2)", []],
  ["$chunk($x[a=1],2)", []],
  ["$count($chunk($x[a=1],2))", 0],
] satisfies [string, number | number[]][])(
  "empty-filter helper %s",
  async (source, expected) => {
    const e = evaluator(source);
    expect(await e.evaluate(source, "output", { x: [{ a: 2 }] })).toEqual(
      expected,
    );
  },
);

test("empty-filter helper still rejects an invalid chunk size", async () => {
  const source = "$chunk($x[a=1],0)";
  await assert.rejects(
    evaluator(source).evaluate(source, "output", { x: [{ a: 2 }] }),
    /positive integer/,
  );
});

test("rejects nested non-JSON and prototype shapes without invoking them", async () => {
  const sources = [
    '{"nested": [$sum]}',
    "function($x){$x}",
    '| $ | {"x":1} |',
    "$x",
  ];
  const e = evaluator(...sources);
  for (const source of sources.slice(0, 3))
    await expect(e.evaluate(source, "when", {})).rejects.toThrow("non-JSON");
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  for (const x of [
    Object.create({ sentinel: 1 }),
    {
      get field() {
        throw Error("invoked");
      },
    },
    { nested: [undefined] },
    new Date(),
    { nested: [Infinity] },
    cyclic,
    Array(1),
    Object.assign([], { extra: "sentinel" }),
    { nested: [Math.abs] },
  ])
    expect(() => asJson(x)).toThrow("non-JSON");
  await expect(
    e.evaluate("$x", "output", { x: { nested: [NaN] } }),
  ).rejects.toThrow("non-JSON");
});

test("a pre-aborted run rejects immediately, including subsequent submissions", async () => {
  const source = "1";
  const stopped = AbortSignal.abort();
  run = new WorkflowEvaluator(
    new Map([[source, compileExpression(source)]]),
    {},
    stopped,
  );
  await assert.rejects(run.evaluate(source, "output", {}), /aborted/);
});
