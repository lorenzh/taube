import { expect, test } from "bun:test";
import { compileExpression } from "../src/workflow-expression.ts";
import {
  checkFormat,
  type Fields,
  type Problem,
} from "../src/workflow-format.ts";
import { templateParts } from "../src/workflow-template.ts";
import { validateWorkflow } from "../src/workflow-validate.ts";

const simple = { a: { transform: "1" } };
function inspect(
  steps: Fields = simple,
  top: Fields = {},
  inputs: string[] = [],
) {
  return validateWorkflow(
    JSON.stringify({ version: 1, steps, ...top }),
    ".",
    inputs,
  );
}
test("checks lexical reads in every pinned JSONata child slot", () => {
  const cases: [string, string[]][] = [
    ["($list)[score > $n]", ["list", "n"]],
    ["$list.x@$v#$i[$i].$v[$n]", ["list", "n"]],
    ["$list.x[$before]#$i[$i].$i", ["list", "before"]],
    ["$list^(>$order,name){$key:$value}", ["list", "order", "key", "value"]],
    ["($f:=function($x)<n:n>{$f($x)};$f($arg))", ["arg"]],
    ["$x ~> $fun(?, $n)", ["x", "fun", "n"]],
    ["|$pattern|{$key:-$val},$del|", ["pattern", "key", "val", "del"]],
    ["$condition ? [$yes,1,'v',true] : $no", ["condition", "yes", "no"]],
    ["«literal {$inside}»", ["inside"]],
    ["$a.*.**", ["a"]],
    ["$a.b.c.%", ["a"]],
    ["/abc/i", []],
    ["$list.{ 'x': field }", ["list"]],
    ["$list.($local := a; $local) & $local", ["list", "local"]],
    ["($inputs := {'x':1}; $inputs.x)", []],
  ];
  for (const [source, refs] of cases) {
    const parsed = compileExpression(source);
    expect(parsed.refs, source).toEqual(refs);
    expect(parsed.bare, source).toEqual([]);
    expect(parsed.inputs, source).toEqual([]);
  }
  expect(compileExpression("$inputs.n").inputs).toEqual(["n"]);
});
test("binds prior steps, loop and spread variables only in their lexical scopes", async () => {
  const { result, expressions } = await inspect({
    n: { transform: "1" },
    list: { transform: "[1,2]" },
    loop: {
      repeat: { max: 2, until: "$probe" },
      steps: { probe: { transform: "($list)[$ > $n] & $round" } },
    },
    after: { transform: "$loop.last.probe" },
  });
  expect(result.problems).toEqual([]);
  expect(expressions.get("($list)[$ > $n] & $round")?.refs).toEqual([
    "list",
    "n",
    "round",
  ]);
  const bad = await inspect({
    outer: { repeat: { max: 1 }, steps: { inner: { transform: "1" } } },
    later: { transform: "$inner" },
  });
  expect(bad.result.problems).toContainEqual(
    expect.objectContaining({
      path: "steps.later.transform",
      rule: "unknown-name",
    }),
  );
});
test("validates ordered defines, stripped functions, collisions and forward diagnostics", async () => {
  const { result } = await inspect(
    {
      a: { when: "a = 1", transform: "$later" },
      later: { transform: "$round" },
      count: { transform: "$inputs.absent + $inputs.absent" },
      used: { transform: "$nope" },
    },
    {
      define: {
        bad: "1",
        uses: "function(){ $laterFn() }",
        laterFn: "function(){1}",
        used: "function($a){$a}",
        bare: "function(){field}",
        ambient: "function(){$$}",
      },
    },
  );
  for (const [path, rule] of [
    ["steps.a.when", "bare-name"],
    ["steps.a.transform", "unknown-name"],
    ["steps.later.transform", "unknown-name"],
    ["steps.count", "identifier"],
    ["steps.used", "identifier"],
    ["steps.count.transform", "unknown-input"],
    ["define.bad", "define-function"],
    ["define.uses", "define-scope"],
    ["define.bare", "bare-name"],
    ["define.ambient", "define-scope"],
  ])
    expect(result.problems).toContainEqual(
      expect.objectContaining({ path, rule }),
    );
  expect(
    result.problems.find((p) => p.path === "steps.a.transform")?.message,
  ).toContain("defined later");
  const unknown = result.problems.filter(
    (p) => p.path === "steps.count.transform",
  );
  expect(unknown).toHaveLength(1);
  expect(unknown[0].message.match(/absent/g)).toHaveLength(1);
  expect(
    result.problems.find((p) => p.path === "steps.later.transform")?.message,
  ).toContain("$round is outside this scope");
  for (const [name, category] of [
    ["count", "built-in function"],
    ["used", "define function"],
  ])
    expect(
      result.problems.find((p) => p.path === `steps.${name}`)?.message,
    ).toContain(`${category} ${name}`);
  for (const fn of ["eval", "now", "millis", "random", "shuffle"]) {
    const { result } = await inspect({ a: { transform: `$${fn}` } });
    expect(result.problems[0]).toMatchObject({
      path: "steps.a.transform",
      rule: "removed-function",
    });
  }
});
test("strict JSON, typed inputs, omissions and defaults", async () => {
  const inputs = {
    s: "string",
    n: "number",
    b: "boolean",
    j: "json",
    d: { type: "number", default: 2 },
  };
  expect((await inspect(simple, { inputs })).result.ok).toBe(true);
  const valid = await inspect(simple, { inputs }, [
    "s= x=y ",
    "n=-1.2e2",
    "b=false",
    'j={"n":1}',
  ]);
  expect(valid.inputs).toEqual({
    s: " x=y ",
    n: -120,
    b: false,
    j: { n: 1 },
    d: 2,
  });
  for (const [pair, rule] of [
    ["n=01", "input-value"],
    ["n=1e400", "input-value"],
    ["b=True", "input-value"],
    ["j={", "input-value"],
    ["x=1", "unknown-input"],
    ["n", "input"],
    ["s=again", "input-duplicate"],
  ]) {
    const { result } = await inspect(simple, { inputs }, ["s=first", pair]);
    expect(result.problems).toContainEqual(
      expect.objectContaining({ path: `inputs.${pair.split("=")[0]}`, rule }),
    );
  }
  expect((await inspect(simple, { inputs }, ["b=true"])).inputs.b).toBe(true);
  const wrong = await inspect(simple, { inputs }, ["b=True"]);
  expect(
    wrong.result.problems.find((p) => p.path === "inputs.b")?.message,
  ).toContain("boolean");
  const invalid = await inspect(simple, {
    inputs: { n: { type: "number", default: "1" } },
  });
  expect(invalid.result.problems[0]).toMatchObject({
    path: "inputs.n",
    rule: "input-default",
  });
  const { result } = await validateWorkflow(
    '{"steps":{"a":{"prompt":"x","pr\\u006fmpt":"y"}}}',
    ".",
  );
  expect(result.problems[0]).toMatchObject({
    path: "steps.a.prompt",
    rule: "duplicate-key",
    message: expect.stringContaining("position 28"),
  });
});
test("reads line arrays and quoted placeholders, diagnosing unsupported comments and regex", async () => {
  const marker = "$" + "{";
  expect(templateParts(`a$${marker}b ${marker}{'x':'}'} }`)).toEqual([
    `a${marker}b `,
    { source: "{'x':'}'} " },
    "",
  ]);
  expect(templateParts(`${marker}$contains('x',/x/) }`)).toHaveLength(3);
  for (const expr of [
    "1 /* note */",
    "$contains('x', /[}]/)",
    "$contains('x', /'/)",
  ])
    expect(() => templateParts(`${marker + expr}}`)).toThrow("transform");
  expect((await inspect({ a: { transform: ["(1 +", "2)"] } })).result.ok).toBe(
    true,
  );
});
function structural(workflow: unknown) {
  const problems: Problem[] = [];
  checkFormat(workflow, (path, rule, message) =>
    problems.push({ path, rule, message }),
  );
  return problems;
}
test("structural schema rejects extra keys, missing fields, multiple discriminators and unavailable features", () => {
  for (const [workflow, path, rule] of [
    [{ version: 2, steps: simple }, "version", "const"],
    [{ version: 1, steps: {} }, "steps", "steps"],
    [{ version: 1, steps: simple, extra: 1 }, "extra", "unknown-key"],
    [
      { version: 1, steps: { a: { prompt: "p", transform: "1" } } },
      "steps.a",
      "step-kind",
    ],
    [
      { version: 1, steps: { a: { transform: "1", readOnly: true } } },
      "steps.a.readOnly",
      "unknown-key",
    ],
    [{ version: 1, steps: { a: { workflow: 1 } } }, "steps.a.workflow", "type"],
    [
      {
        version: 1,
        steps: { a: { repeat: { max: 1, state: {} }, steps: simple } },
      },
      "steps.a.repeat.state.next",
      "required",
    ],
  ] as const)
    expect(structural(workflow)).toContainEqual(
      expect.objectContaining({ path, rule }),
    );
});
test("schema subset recurses over properties, items and additionalProperties", () => {
  const step = (schema: unknown) => ({
    version: 1,
    steps: { a: { prompt: "p", agent: "t", schema } },
  });
  const allowed = {
    type: "array",
    items: {
      type: "object",
      properties: {
        n: { type: ["integer", "null"], minimum: -1, maximum: 5 },
        s: {
          type: "string",
          minLength: 1,
          maxLength: 3,
          enum: ["abc"],
          description: "value",
        },
      },
      required: ["n"],
      additionalProperties: { const: 1 },
    },
    minItems: 0,
    maxItems: 3,
  };
  expect(structural(step(allowed))).toEqual([]);
  for (const keyword of [
    "pattern",
    "$ref",
    "anyOf",
    "oneOf",
    "allOf",
    "not",
    "format",
    "patternProperties",
    "unknown",
  ]) {
    expect(
      structural(
        step({ type: "object", additionalProperties: { [keyword]: 1 } }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        path: `steps.a.schema.additionalProperties.${keyword}`,
        rule: "unknown-key",
      }),
    );
  }
  for (const [key, value] of Object.entries({
    type: "date",
    properties: [],
    required: [1],
    additionalProperties: 1,
    items: [],
    minItems: -1,
    maxItems: 0.5,
    minLength: -1,
    maxLength: "2",
    minimum: false,
    maximum: "x",
    description: 1,
    enum: [],
  })) {
    expect(
      structural(step({ [key]: value })).some((p) =>
        p.path.startsWith(`steps.a.schema.${key}`),
      ),
    ).toBe(true);
  }
});
test("validates every limit, nesting, globally unique IDs and step count", async () => {
  const defaults = (await inspect()).result.limits;
  for (const [name, max] of Object.entries({
    maxDispatches: 200,
    concurrency: 8,
    maxSpread: 50,
    maxRounds: 20,
    retries: 3,
    schemaRetries: 5,
    stepTimeout: 7200,
    runTimeout: 28800,
  })) {
    expect(defaults[name]).toBeDefined();
    for (const n of [
      max + 1,
      0.5,
      name.toLowerCase().includes("retries") ? -1 : 0,
    ]) {
      expect(
        (await inspect(simple, { limits: { [name]: n } })).result.problems[0]
          .path,
      ).toBe(`limits.${name}`);
    }
  }
  expect(
    (await inspect(simple, { limits: { other: 1 } })).result.problems[0],
  ).toMatchObject({ path: "limits.other", rule: "unknown-key" });
  const loop = (steps: Fields) => ({ repeat: { max: 1 }, steps });
  const { result } = await inspect({
    a: loop({ b: loop({ c: loop({ d: loop(simple) }) }) }),
    b: { transform: "1" },
  });
  expect(result.problems.map((p) => p.rule)).toEqual([
    "loop-depth",
    "duplicate-id",
  ]);
  const many = Object.fromEntries(
    Array.from({ length: 201 }, (_, i) => [`s${i}`, { transform: "1" }]),
  );
  expect((await inspect(many)).result.problems[0]).toMatchObject({
    path: "steps",
    rule: "step-count",
  });
  expect(
    (await inspect({ a: { workflow: "$inputs" } })).result.dispatchBound,
  ).toBeNull();
});

test("checks static steps, nesting and continuation constraints before dispatch", async () => {
  const { result } = await inspect(
    {
      shared: { transform: "1" },
      worker: {
        prompt: "p",
        continue: "shared",
        model: "m",
        effort: "e",
        timeout: 2,
        minOk: 1,
        worktree: true,
        schema: { type: "string" },
      },
      self: { prompt: "p", continue: "self", spread: "$item" },
      loop: { repeat: { max: 2 }, steps: { shared: { transform: "1" } } },
      outer: { when: "$index", transform: "$state" },
      constructor: { transform: "1" },
    },
    { limits: { stepTimeout: 1, maxRounds: 1 } },
  );
  for (const [path, rule] of [
    ["steps.worker.schema.type", "enum"],
    ["steps.worker.model", "continue-inherits"],
    ["steps.worker.effort", "continue-inherits"],
    ["steps.worker.continue", "continue"],
    ["steps.worker.timeout", "timeout"],
    ["steps.worker.minOk", "spread"],
    ["steps.worker.worktree", "spread"],
    ["steps.self.spread", "unknown-name"],
    ["steps.self.continue", "continue"],
    ["steps.loop.repeat.max", "repeat-max"],
    ["steps.loop.steps.shared", "duplicate-id"],
    ["steps.outer.when", "unknown-name"],
    ["steps.outer.transform", "unknown-name"],
    ["steps.constructor", "identifier"],
  ])
    expect(result.problems).toContainEqual(
      expect.objectContaining({ path, rule }),
    );
});
test("preserves source order even when reporting invalid numeric step names", async () => {
  const { result } = await validateWorkflow(
    '{"version":1,"steps":{"z":{"transform":"1"},"2":{"transform":"2"}}}',
    ".",
  );
  expect(result.steps.map((s) => s.id)).toEqual(["z", "2"]);
  expect(result.problems[0]).toMatchObject({
    path: "steps.2",
    rule: "identifier",
  });
});

test("rejects unhandled AST slots and decorated defines, including grouped inputs", async () => {
  const { expressionReads } = await import("../src/workflow-expression.ts");
  expect(() => expressionReads({ type: "future-node" })).toThrow("Unsupported");
  expect(() =>
    expressionReads({
      type: "block",
      futureChild: { type: "variable", value: "hidden" },
    }),
  ).toThrow("Unsupported");
  const { result } = await inspect(
    { x: { transform: "($inputs).missing" } },
    { define: { decorated: "function(){1}[]" } },
  );
  expect(result.problems.map((p) => [p.path, p.rule])).toEqual([
    ["define.decorated", "define-function"],
    ["steps.x.transform", "unknown-input"],
  ]);
});
test("distinguishes placeholder template text, regex literals and division", () => {
  const marker = "$" + "{";
  for (const expr of [
    "<<don't end at \\} {1}>>",
    "« {<<{2}>>} »",
    "(4 / 2) / 2",
    "($n; /abc/)",
  ]) {
    expect(templateParts(`${marker + expr}}`)).toEqual([
      "",
      { source: expr },
      "",
    ]);
  }
  expect(() => templateParts(`${marker}(true and /x{2}/)}`)).toThrow(
    "transform",
  );
});
test("reports the second key even when it replaces a differently shaped value", async () => {
  const { result } = await validateWorkflow(
    '{"a":{"nested":[]},"a":null}',
    ".",
  );
  expect(result.problems[0]).toMatchObject({
    path: "a",
    rule: "duplicate-key",
  });
  for (const text of [
    '{"a":1,}',
    "[0,]",
    '{"a":1 "b":2}',
    "1 2",
    '"unclosed',
    "[01]",
    "\u00a0null",
    "\ufeff{}",
    '{"n":1e400}',
  ]) {
    expect((await validateWorkflow(text, ".")).result.problems[0].rule).toBe(
      "json",
    );
  }
});
