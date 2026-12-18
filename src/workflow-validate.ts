import { errorMessage } from "./shared/errors.ts";
import type { Grants, WorkflowModes } from "./workflow/modes.ts";
import { Selections, type SettingSource } from "./workflow/selections.ts";
import { resolveTargets } from "./workflow/targets.ts";
import {
  compileExpression,
  functions,
  lines,
  removed,
} from "./workflow-expression.ts";
import {
  checkFormat,
  checkSubworkflow,
  defaultLimits,
  type Fields,
  fields,
  type Problem,
} from "./workflow-format.ts";
import { checkRequiredInputs, workflowInputs } from "./workflow-input.ts";
import {
  parseWorkflowJson,
  WorkflowJsonError,
  workflowEntries,
} from "./workflow-json.ts";
import { templateParts } from "./workflow-template.ts";

const reserved = new Set([
  "inputs",
  "index",
  "item",
  "round",
  "state",
  "__proto__",
  "prototype",
  "constructor",
]);
type Scope = { names: Set<string>; later: Set<string>; depth: number };
type StepSummary = {
  id: string;
  kind: string;
  when?: string;
  steps?: StepSummary[];
  [key: string]: unknown;
};
type Compiled = ReturnType<typeof compileExpression>;
export function validationResult() {
  return {
    ok: false,
    problems: [] as Problem[],
    steps: [] as StepSummary[],
    targets: [] as string[],
    limits: defaultLimits(),
    dispatchBound: 0 as number | null,
    warnings: [] as string[],
  };
}
type WorktreePolicy = { worktree?: boolean; writes?: boolean };
export type ValidationOptions = WorktreePolicy &
  SettingSource & { live?: Grants; planAtRun?: boolean };
class Validator {
  policy?: WorktreePolicy;
  constructor(policy?: WorktreePolicy) {
    this.policy = policy;
  }
  result = validationResult();
  expressions = new Map<string, Compiled>();
  definitions = new Set<string>();
  seen = new Set<string>();
  enclosingLoops = 0;
  selections = new Selections(this.result.problems);
  forceReadOnly = false;
  stepCount = 0;
  inputNames = new Set<string>();
  continuable = new Set<string>();
  problem = (path: string, rule: string, message: string) => {
    this.result.problems.push({ path, rule, message });
  };
  compile(path: string, v: unknown) {
    const source = lines(v);
    if (source === undefined) return;
    try {
      let expr = this.expressions.get(source);
      if (!expr) {
        expr = compileExpression(source);
        this.expressions.set(source, expr);
      }
      return expr;
    } catch (e) {
      this.problem(
        path,
        "expression",
        `Correct the JSONata expression. ${errorMessage(e)}`,
      );
    }
  }
  expression(path: string, v: unknown, scope: Scope, define = false) {
    const expr = this.compile(path, v);
    if (!expr) return;
    if (define && !expr.literal)
      this.problem(path, "define-function", "Write one function literal.");
    if (define && expr.context)
      this.problem(path, "define-scope", "Pass the context as a parameter.");
    for (const name of expr.bare)
      this.problem(
        path,
        "bare-name",
        `Use $${name} for a variable or quote the text.`,
      );
    for (const name of expr.refs) this.reference(path, name, scope, define);
    for (const input of expr.inputs)
      if (!this.inputNames.has(input))
        this.problem(
          path,
          "unknown-input",
          `Declare input ${input} before reading it.`,
        );
  }
  reference(path: string, name: string, scope: Scope, define: boolean) {
    if (removed.has(name))
      return this.problem(
        path,
        "removed-function",
        `Replace $${name} with a deterministic expression.`,
      );
    if (scope.names.has(name) || this.definitions.has(name)) return;
    if (functions.has(name) && name !== "round") return;
    const reason = scope.later.has(name)
      ? "is defined later"
      : "is outside this scope";
    this.problem(
      path,
      define ? "define-scope" : "unknown-name",
      `$${name} ${reason}. Use an earlier binding in scope.`,
    );
  }
  identifier(path: string, name: string) {
    let collision = "";
    if (reserved.has(name)) collision = "reserved name";
    else if (functions.has(name) || removed.has(name))
      collision = "built-in function";
    else if (this.definitions.has(name)) collision = "define function";
    if (collision || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      this.problem(
        path,
        "identifier",
        `Choose a unique identifier. ${name} ${collision ? `collides with ${collision} ${name}` : "is invalid"}.`,
      );
  }
  define(raw: Fields) {
    const scope = {
      names: new Set<string>(),
      later: new Set(Object.keys(raw)),
      depth: 0,
    };
    for (const [id, v] of workflowEntries(raw)) {
      this.identifier(`define.${id}`, id);
      scope.later.delete(id);
      this.expression(`define.${id}`, v, scope, true);
      this.definitions.add(id);
    }
  }
  level(steps: Fields, path: string, scope: Scope, factor: number) {
    const list: StepSummary[] = [];
    for (const id of Object.keys(steps)) scope.later.add(id);
    for (const [id, v] of workflowEntries(steps)) {
      const p = `${path}.${id}`;
      this.stepCount++;
      this.identifier(p, id);
      if (this.seen.has(id))
        this.problem(
          p,
          "duplicate-id",
          "Choose a step ID unique across all nested steps.",
        );
      this.seen.add(id);
      scope.later.delete(id);
      list.push(this.step(id, fields(v), p, scope, factor));
      scope.names.add(id);
    }
    return list;
  }
  step(
    id: string,
    s: Fields,
    p: string,
    scope: Scope,
    factor: number,
  ): StepSummary {
    this.selections.inspect(p, s);
    this.expression(`${p}.when`, s.when, scope);
    const summary = { id, when: lines(s.when) };
    if (Object.hasOwn(s, "prompt"))
      return Object.assign(this.agent(id, s, p, scope, factor), summary);
    if (Object.hasOwn(s, "repeat"))
      return {
        ...summary,
        kind: "loop",
        ...this.loop(s, p, scope, factor),
      };
    if (Object.hasOwn(s, "workflow")) {
      this.result.dispatchBound = null;
      this.expression(`${p}.workflow`, s.workflow, scope);
      return { ...summary, kind: "workflow" };
    }
    this.expression(`${p}.transform`, s.transform, scope);
    return { ...summary, kind: "transform" };
  }
  loop(s: Fields, p: string, scope: Scope, factor: number) {
    const repeat = fields(s.repeat);
    const max = typeof repeat.max === "number" ? repeat.max : 0;
    if (max > this.result.limits.maxRounds)
      this.problem(
        `${p}.repeat.max`,
        "repeat-max",
        "Reduce max to limits.maxRounds or lower.",
      );
    const inner = {
      names: new Set(scope.names).add("round"),
      later: new Set(scope.later),
      depth: scope.depth + 1,
    };
    const state = fields(repeat.state);
    if (repeat.state !== undefined) {
      this.expression(`${p}.repeat.state.init`, state.init, scope);
      inner.names.add("state");
    }
    if (inner.depth + this.enclosingLoops > 3) {
      this.problem(p, "loop-depth", "Use at most three nested loops.");
      return { max };
    }
    const steps = this.level(
      fields(s.steps),
      `${p}.steps`,
      inner,
      factor * (Number.isInteger(max) ? max : 0),
    );
    this.expression(`${p}.repeat.state.next`, state.next, inner);
    this.expression(`${p}.repeat.until`, repeat.until, inner);
    return { max, steps, until: lines(repeat.until) };
  }
  prompt(p: string, template: unknown, scope: Scope) {
    const text = lines(template);
    if (!text?.trim())
      return this.problem(p, "prompt", "Supply non-empty prompt text.");
    try {
      for (const part of templateParts(text))
        if (typeof part !== "string") this.expression(p, part.source, scope);
    } catch (e) {
      this.problem(p, "prompt", errorMessage(e));
    }
  }
  conversation(id: string, s: Fields, p: string, scope: Scope) {
    const follows = s.continue;
    if (follows !== undefined && s.spread !== undefined)
      this.problem(
        `${p}.continue`,
        "continue",
        "Remove continue from a spread.",
      );
    if (follows === undefined || follows === id) {
      if (follows === id && !scope.depth)
        this.problem(
          `${p}.continue`,
          "continue",
          "Use self-continuation only inside a loop.",
        );
      const agent =
        typeof s.agent === "string" ? s.agent.trim() : fields(s.agent).$setting;
      if (typeof agent !== "string" || !agent)
        this.problem(`${p}.agent`, "agent", "Supply a target ID.");
    } else this.continued(s, p, follows);
  }
  continued(s: Fields, p: string, follows: unknown) {
    for (const k of ["agent", "model", "effort"])
      if (Object.hasOwn(s, k))
        this.problem(
          `${p}.${k}`,
          "continue-inherits",
          `Remove inherited ${k}.`,
        );
    if (typeof follows === "string" && this.continuable.has(follows)) return;
    this.problem(
      `${p}.continue`,
      "continue",
      "Name an earlier agent step without spread.",
    );
  }
  agentOptions(s: Fields, p: string) {
    if (
      typeof s.timeout === "number" &&
      s.timeout > this.result.limits.stepTimeout
    )
      this.problem(
        `${p}.timeout`,
        "timeout",
        "Use a timeout at or below limits.stepTimeout.",
      );
    if (
      s.spread !== undefined &&
      s.worktree === true &&
      this.policy &&
      !this.policy.worktree
    )
      this.problem(
        `${p}.worktree`,
        "worktree",
        "Isolated spread elements require --worktree.",
      );
    if (
      s.spread !== undefined &&
      this.policy?.writes &&
      !s.readOnly &&
      s.worktree === undefined
    )
      this.problem(
        `${p}.worktree`,
        "worktree",
        'Set worktree to true or "shared" for a potentially writing spread.',
      );
    if (
      typeof s.maxItems === "number" &&
      s.maxItems > this.result.limits.maxSpread
    )
      this.problem(
        `${p}.maxItems`,
        "maxItems",
        "Reduce maxItems or raise limits.maxSpread within its allowed range.",
      );
    for (const k of ["minOk", "worktree", "maxItems"])
      if (s[k] !== undefined && s.spread === undefined)
        this.problem(`${p}.${k}`, "spread", `Use ${k} only on a spread step.`);
  }
  agent(id: string, s: Fields, p: string, scope: Scope, factor: number) {
    const spread = s.spread !== undefined;
    const inner = spread
      ? { ...scope, names: new Set([...scope.names, "item", "index"]) }
      : scope;
    this.expression(`${p}.spread`, s.spread, scope);
    this.prompt(`${p}.prompt`, s.prompt, inner);
    if (s.followUpPrompt !== undefined) {
      const field = `${p}.followUpPrompt`;
      const repeats = !scope.depth || factor > 1;
      if (s.continue === undefined || (s.continue === id && !repeats))
        this.problem(field, "continue", "Name a reachable continuation.");
      this.prompt(field, s.followUpPrompt, inner);
    }
    this.agentOptions(s, p);
    this.conversation(id, s, p, scope);
    const readOnly = this.forceReadOnly || s.readOnly === true;
    if (!spread) this.continuable.add(id);
    const l = this.result.limits;
    const schema = s.schema !== undefined;
    if (this.result.dispatchBound !== null)
      this.result.dispatchBound +=
        factor *
        (spread ? Number(s.maxItems ?? l.maxSpread) : 1) *
        (1 + l.retries) *
        (schema ? 1 + l.schemaRetries : 1);
    const summary = {
      kind: "agent",
      agent: "",
      continue: s.continue,
      readOnly,
      schema,
      spread: lines(s.spread),
    };
    this.selections.prompts.push({ id, path: p, step: s, summary });
    return summary;
  }
}
export function inspectWorkflow(
  text: string,
  pairs: string[] = [],
  requireInputs = false,
  policy?: WorktreePolicy,
) {
  const v = new Validator(policy);
  const result = v.result;
  let inputs: Fields = {};
  let raw: Fields = {};
  try {
    const parsed = parseWorkflowJson(text);
    checkFormat(parsed, v.problem);
    raw = fields(parsed);
    v.selections.declare(fields(raw.settings));
    const limits = fields(raw.limits);
    for (const k of Object.keys(result.limits))
      if (Number.isInteger(limits[k])) result.limits[k] = Number(limits[k]);
    inputs = workflowInputs(fields(raw.inputs), pairs, result.problems);
    v.inputNames = new Set(Object.keys(fields(raw.inputs)));
    if (requireInputs) checkRequiredInputs(v.inputNames, inputs, v.problem);
    v.define(fields(raw.define));
    const scope = {
      names: new Set(["inputs"]),
      later: new Set<string>(),
      depth: 0,
    };
    result.steps = v.level(fields(raw.steps), "steps", scope, 1);
    v.expression("output", raw.output, scope);
    if (v.stepCount > 200)
      v.problem("steps", "step-count", "Use at most 200 step definitions.");
    if (
      result.dispatchBound !== null &&
      result.dispatchBound > result.limits.maxDispatches
    )
      result.warnings.push(
        `Worst case ${result.dispatchBound} exceeds maxDispatches (${result.limits.maxDispatches}).`,
      );
  } catch (e) {
    if (e instanceof WorkflowJsonError) v.problem(e.path, e.rule, e.message);
    else
      v.problem("", "json", `Supply valid workflow JSON. ${errorMessage(e)}`);
  }
  result.ok = !result.problems.length;
  const { selections } = v;
  const detail = {
    steps: selections.steps,
    settings: [...selections.settings.values()],
  };
  return {
    result,
    inputs,
    raw,
    expressions: v.expressions,
    selections,
    detail,
  };
}

export async function validateWorkflow(
  text: string,
  cwd: string,
  pairs: string[] = [],
  requireInputs = false,
  policy: ValidationOptions = {},
) {
  const program = inspectWorkflow(text, pairs, requireInputs, policy);
  const { selections, result } = program;
  const resolvedSettings = result.ok ? selections.values(policy) : {};
  const { effectiveSteps } = await resolveTargets(
    selections,
    resolvedSettings,
    result,
    {
      cwd,
      grants: policy.live,
      futureCheckout: policy.worktree,
      skipModes: policy.planAtRun,
    },
  );
  result.ok = !result.problems.length;
  return { ...program, resolvedSettings, effectiveSteps };
}

export function validateTransform(source: string, values: Fields) {
  const v = new Validator();
  const names = new Set(Object.keys(values));
  for (const name of names) {
    if (!["inputs", "round", "item", "index", "state"].includes(name))
      v.identifier("values", name);
  }
  v.inputNames = new Set(Object.keys(fields(values.inputs)));
  v.expression("transform", source, { names, later: new Set(), depth: 0 });
  if (v.result.problems.length) throw Error(v.result.problems[0].message);
  return v.expressions;
}

export async function validateSubworkflow(
  raw: unknown,
  outer: Awaited<ReturnType<typeof validateWorkflow>>,
  names: Set<string>,
  enclosingLoops: number,
  cwd: string,
  policy: WorktreePolicy & { grants?: Grants; checked?: WorkflowModes },
) {
  const v = new Validator(policy);
  checkSubworkflow(raw, v.problem);
  const { steps, output } = fields(raw);
  if (!v.result.problems.length) {
    v.result.limits = outer.result.limits;
    v.forceReadOnly = !policy.writes;
    v.enclosingLoops = enclosingLoops;
    v.definitions = new Set(Object.keys(fields(outer.raw.define)));
    v.inputNames = new Set(Object.keys(fields(outer.raw.inputs)));
    v.seen = new Set(names);
    const scope = { names, later: new Set<string>(), depth: 0 };
    v.level(fields(steps), "steps", scope, 1);
    v.expression("output", output, scope);
    await resolveTargets(v.selections, {}, v.result, {
      ...policy,
      cwd,
      allowed: outer.result.targets,
      skipModes: true,
    });
    if (v.stepCount > 200)
      v.problem("steps", "step-count", "Use at most 200 step definitions.");
  }
  if (v.result.problems.length) {
    const { path, rule, message } = v.result.problems[0];
    throw Error(`${path} (${rule}): ${message}`);
  }
  return { steps: fields(steps), output, expressions: v.expressions };
}
