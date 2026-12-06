// biome-ignore-all lint/suspicious/noTemplateCurlyInString: workflow prompts use ${} placeholders.
// Prototype workflow engine. A workflow is a JSON graph of steps. Agent steps
// are ordinary Taube dispatches; everything else is control flow or a pure
// expression over earlier results.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import vm from "node:vm";
import { callerOptions } from "./caller.ts";
import { taubeChildEnv, taubeHome } from "./home.ts";
import { parsePermissionMode, permissionModeOptions } from "./permission.ts";

type Schema = Record<string, unknown>;
type Scope = Record<string, unknown>;
export type Problem = { path: string; message: string };

type Common = { when?: string };
type AgentStep = Common & {
  agent: string;
  prompt: string;
  output?: Schema;
  session?: string;
  spread?: string;
  model?: string;
  effort?: string;
};
type TransformStep = Common & { transform: string };
type RepeatStep = Common & {
  repeat: { max: number; until: string };
  steps: Record<string, Step>;
};
type SubStep = Common & { workflow: string };
type Step = AgentStep | TransformStep | RepeatStep | SubStep;

const limitDefaults = {
  /** Every dispatch counts: first attempts, retries and schema follow-ups. */
  maxDispatches: 50,
  /** Fresh attempts after a failed dispatch. */
  retries: 1,
  /** Follow-ups that ask for a reply matching the output schema. */
  schemaRetries: 2,
  maxSpread: 20,
  concurrency: 4,
};
type Limits = typeof limitDefaults;
const maxRepeat = 20;
const maxDepth = 2;

export type Graph = {
  expr: "js" | "jsonata";
  inputs: Record<string, "string" | "number" | "boolean" | "json">;
  limits: Limits;
  steps: Record<string, Step>;
  output?: string;
};

export class WorkflowError extends Error {
  readonly problems: Problem[];
  constructor(problems: Problem[]) {
    super(problems.map((p) => `${p.path}: ${p.message}`).join("\n"));
    this.problems = problems;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Expressions

type Compiled = {
  evaluate(scope: Scope): Promise<unknown>;
  /** Root names the expression reads, when the language can tell. */
  refs?: string[];
};

function compileJs(source: string): Compiled {
  // The context only ever holds JSON text, so no host object reaches the
  // expression. node:vm is still not a security boundary.
  const script = new vm.Script(
    `(() => { const json = (v) => JSON.stringify(v); with (JSON.parse(__scope)) { return JSON.stringify((${source}\n)) ?? "null"; } })()`,
  );
  return {
    async evaluate(scope) {
      const context = vm.createContext(
        Object.assign(Object.create(null), { __scope: JSON.stringify(scope) }),
        { codeGeneration: { strings: false, wasm: false } },
      );
      return JSON.parse(script.runInContext(context, { timeout: 1000 }));
    },
  };
}

type Ast = {
  type: string;
  value?: unknown;
  steps?: Ast[];
  [key: string]: unknown;
};

function jsonataRefs(node: unknown, refs: Set<string>) {
  if (Array.isArray(node)) {
    for (const child of node) jsonataRefs(child, refs);
    return;
  }
  if (!isObject(node)) return;
  const ast = node as Ast;
  if (ast.type === "name" && typeof ast.value === "string") {
    refs.add(ast.value);
    return;
  }
  if (ast.type === "path" && ast.steps?.length) {
    // Later steps and predicates resolve against the step's context, not
    // against the workflow scope.
    const [first] = ast.steps;
    if (first.type === "name" && typeof first.value === "string")
      refs.add(first.value);
    else jsonataRefs(first, refs);
    return;
  }
  for (const [key, child] of Object.entries(ast)) {
    if (key !== "type" && key !== "value") jsonataRefs(child, refs);
  }
}

async function compileJsonata(source: string): Promise<Compiled> {
  const { default: jsonata } = await import("jsonata");
  const expression = jsonata(source);
  const refs = new Set<string>();
  jsonataRefs(expression.ast(), refs);
  return {
    refs: [...refs],
    async evaluate(scope) {
      const value = await expression.evaluate(structuredClone(scope));
      return value === undefined ? null : JSON.parse(JSON.stringify(value));
    },
  };
}

/** Split a prompt into literal text and `${expression}` parts. */
function templateParts(template: string) {
  const parts: (string | { source: string })[] = [];
  let rest = template;
  for (;;) {
    const start = rest.indexOf("${");
    if (start < 0) break;
    let depth = 1;
    let end = start + 2;
    for (; end < rest.length && depth; end++) {
      if (rest[end] === "{") depth++;
      else if (rest[end] === "}") depth--;
    }
    if (depth) throw new Error("Unclosed ${ in prompt.");
    parts.push(rest.slice(0, start), {
      source: rest.slice(start + 2, end - 1),
    });
    rest = rest.slice(end);
  }
  parts.push(rest);
  return parts;
}

// ---------------------------------------------------------------------------
// Output schemas

/** Check a value against the JSON Schema subset the prototype supports. */
export function schemaErrors(value: unknown, schema: Schema, path = "$") {
  const errors: string[] = [];
  const kind =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "array"
        : Number.isInteger(value)
          ? "integer"
          : typeof value;
  const types =
    schema.type === undefined ? undefined : [schema.type].flat().map(String);
  if (
    types &&
    !types.includes(kind) &&
    !(kind === "integer" && types.includes("number"))
  ) {
    return [`${path} must be ${types.join(" or ")}, got ${kind}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    errors.push(`${path} must be one of ${JSON.stringify(schema.enum)}`);
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const name of Array.isArray(schema.required) ? schema.required : []) {
      if (!(name in value)) errors.push(`${path}.${name} is required`);
    }
    for (const [name, child] of Object.entries(value)) {
      if (isObject(properties[name]))
        errors.push(
          ...schemaErrors(child, properties[name], `${path}.${name}`),
        );
      else if (schema.additionalProperties === false)
        errors.push(`${path}.${name} is not allowed`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      errors.push(`${path} needs at least ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      errors.push(`${path} allows at most ${schema.maxItems} items`);
    if (isObject(schema.items)) {
      const items = schema.items;
      value.forEach((child, index) => {
        errors.push(...schemaErrors(child, items, `${path}[${index}]`));
      });
    }
  }
  return errors;
}

/** Find the JSON value in a reply that may wrap it in prose or a fence. */
export function extractJson(reply: string): { value: unknown } | undefined {
  const fences = [...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const candidates = [reply, ...fences.map((match) => match[1]).reverse()];
  const starts = [reply.indexOf("{"), reply.indexOf("[")].filter(
    (index) => index >= 0,
  );
  const end = Math.max(reply.lastIndexOf("}"), reply.lastIndexOf("]"));
  if (starts.length && end > Math.min(...starts))
    candidates.push(reply.slice(Math.min(...starts), end + 1));
  for (const candidate of candidates) {
    try {
      return { value: JSON.parse(candidate.trim()) };
    } catch {}
  }
}

function schemaBrief(schema: Schema) {
  return `\n\nEnd your reply with one JSON value that matches this JSON Schema. Put nothing after it.\n${JSON.stringify(schema)}`;
}

// ---------------------------------------------------------------------------
// Validation

const idPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const reserved = ["inputs", "item", "index", "round", "json"];
const stepKeys = {
  agent: [
    "agent",
    "prompt",
    "output",
    "session",
    "spread",
    "model",
    "effort",
    "when",
  ],
  transform: ["transform", "when"],
  repeat: ["repeat", "steps", "when"],
  workflow: ["workflow", "when"],
} as const;
type Kind = keyof typeof stepKeys;

function stepKind(step: unknown): Kind | undefined {
  if (!isObject(step)) return undefined;
  const kinds = (Object.keys(stepKeys) as Kind[]).filter((kind) =>
    Object.hasOwn(step, kind),
  );
  return kinds.length === 1 ? kinds[0] : undefined;
}

type Program = { graph: Graph; compiled: Map<string, Compiled> };

/**
 * Check a graph before any dispatch. `outer` names values a dynamic
 * sub-workflow may read from the workflow that produced it.
 */
export async function loadGraph(
  raw: unknown,
  outer: readonly string[] = [],
): Promise<Program> {
  const problems: Problem[] = [];
  const compiled = new Map<string, Compiled>();
  const problem = (path: string, message: string) =>
    problems.push({ path, message });
  if (!isObject(raw) || !isObject(raw.steps) || !Object.keys(raw.steps).length)
    throw new WorkflowError([
      { path: "steps", message: "A workflow needs a non-empty steps object." },
    ]);
  for (const key of Object.keys(raw)) {
    if (!["expr", "inputs", "limits", "steps", "output"].includes(key))
      problem(key, "Unknown property.");
  }
  const expr = raw.expr ?? "js";
  if (expr !== "js" && expr !== "jsonata")
    throw new WorkflowError([
      { path: "expr", message: 'Use "js" or "jsonata".' },
    ]);
  const inputs: Graph["inputs"] = {};
  for (const [name, type] of Object.entries(
    isObject(raw.inputs) ? raw.inputs : {},
  )) {
    if (
      type === "string" ||
      type === "number" ||
      type === "boolean" ||
      type === "json"
    )
      inputs[name] = type;
    else problem(`inputs.${name}`, "Use string, number, boolean or json.");
  }
  const limits = { ...limitDefaults };
  for (const [name, value] of Object.entries(
    isObject(raw.limits) ? raw.limits : {},
  )) {
    if (!(name in limits) || !Number.isInteger(value) || (value as number) < 0)
      problem(`limits.${name}`, "Unknown limit or not a whole number.");
    else limits[name as keyof Limits] = value as number;
  }

  async function expression(
    path: string,
    source: unknown,
    known: readonly string[],
  ) {
    if (typeof source !== "string" || !source.trim())
      return problem(path, "Needs an expression.");
    try {
      const result =
        expr === "js" ? compileJs(source) : await compileJsonata(source);
      compiled.set(source, result);
      for (const ref of result.refs ?? []) {
        if (!known.includes(ref))
          problem(path, `Reads ${ref}, which no earlier step provides.`);
      }
    } catch (error) {
      problem(path, `Invalid expression: ${(error as Error).message}`);
    }
  }

  const agents = new Map<string, AgentStep>();
  const seen = new Set<string>();
  async function level(
    steps: Record<string, unknown>,
    prefix: string,
    scope: string[],
  ) {
    for (const [id, step] of Object.entries(steps)) {
      const path = `${prefix}${id}`;
      if (!idPattern.test(id) || reserved.includes(id))
        problem(path, "Step IDs are identifiers and not reserved names.");
      if (seen.has(id)) problem(path, "Step IDs are unique in a workflow.");
      seen.add(id);
      const kind = stepKind(step);
      if (!kind || !isObject(step)) {
        problem(
          path,
          "Needs exactly one of agent, transform, repeat, workflow.",
        );
        continue;
      }
      for (const key of Object.keys(step)) {
        if (!(stepKeys[kind] as readonly string[]).includes(key))
          problem(`${path}.${key}`, `Unknown property for a ${kind} step.`);
      }
      if (step.when !== undefined)
        await expression(`${path}.when`, step.when, scope);
      if (kind === "transform")
        await expression(`${path}.transform`, step.transform, scope);
      if (kind === "workflow")
        await expression(`${path}.workflow`, step.workflow, scope);
      if (kind === "agent") {
        const inner =
          step.spread === undefined ? scope : [...scope, "item", "index"];
        if (step.spread !== undefined)
          await expression(`${path}.spread`, step.spread, scope);
        if (typeof step.agent !== "string" || !step.agent.trim())
          problem(`${path}.agent`, "Needs a target ID.");
        if (step.output !== undefined && !isObject(step.output))
          problem(`${path}.output`, "Needs a JSON Schema object.");
        if (typeof step.prompt !== "string" || !step.prompt.trim())
          problem(`${path}.prompt`, "Needs a prompt.");
        else {
          try {
            for (const part of templateParts(step.prompt)) {
              if (typeof part !== "string")
                await expression(`${path}.prompt`, part.source, inner);
            }
          } catch (error) {
            problem(`${path}.prompt`, (error as Error).message);
          }
        }
        const source =
          typeof step.session === "string"
            ? agents.get(step.session)
            : undefined;
        if (step.session !== undefined && step.session !== "keep") {
          if (!source || source.spread !== undefined)
            problem(
              `${path}.session`,
              'Use "keep" or the ID of an earlier agent step without spread.',
            );
          else if (source.agent !== step.agent)
            problem(
              `${path}.session`,
              `Step ${step.session} runs on ${source.agent}.`,
            );
        }
        if (step.session !== undefined && step.spread !== undefined)
          problem(`${path}.session`, "A spread step starts fresh sessions.");
        agents.set(id, step as AgentStep);
      }
      if (kind === "repeat") {
        const { repeat, steps: inner } = step;
        const max = isObject(repeat) ? repeat.max : undefined;
        if (!Number.isInteger(max) || (max as number) < 1)
          problem(`${path}.repeat.max`, "Needs a whole number from 1.");
        else if ((max as number) > maxRepeat)
          problem(`${path}.repeat.max`, `At most ${maxRepeat} rounds.`);
        if (!isObject(inner) || !Object.keys(inner).length)
          problem(`${path}.steps`, "Needs a non-empty steps object.");
        else {
          // A later round reads the values of the round before it.
          const names = [...scope, "round", ...Object.keys(inner)];
          await level(inner, `${path}.steps.`, names);
          await expression(
            `${path}.repeat.until`,
            isObject(repeat) ? repeat.until : undefined,
            names,
          );
        }
      }
      scope.push(id);
    }
  }
  const names = ["inputs", ...outer];
  await level(raw.steps, "steps.", names);
  if (raw.output !== undefined) await expression("output", raw.output, names);
  if (problems.length) throw new WorkflowError(problems);
  return {
    graph: {
      expr,
      inputs,
      limits,
      steps: raw.steps as Graph["steps"],
      output: raw.output as string | undefined,
    },
    compiled,
  };
}

/** What a workflow will do, for approval before the first dispatch. */
export function plan({ graph }: Program) {
  const describe = (steps: Record<string, Step>): unknown[] =>
    Object.entries(steps).map(([id, step]) => {
      const kind = stepKind(step) as Kind;
      if (kind === "agent") {
        const { agent, session, spread, when, output } = step as AgentStep;
        return {
          id,
          kind,
          agent,
          session,
          spread,
          when,
          schema: output !== undefined,
        };
      }
      if (kind === "repeat") {
        const { repeat, steps: inner, when } = step as RepeatStep;
        return { id, kind, when, ...repeat, steps: describe(inner) };
      }
      return { id, kind, when: step.when };
    });
  return {
    ok: true,
    expr: graph.expr,
    inputs: graph.inputs,
    limits: graph.limits,
    steps: describe(graph.steps),
  };
}

// ---------------------------------------------------------------------------
// Running

export type DispatchRequest = {
  target: string;
  prompt: string;
  /** Follow up in this Taube session instead of starting a new one. */
  sessionId?: string;
  model?: string;
  effort?: string;
  requestId: string;
};
export type DispatchResult = {
  ok: boolean;
  text: string;
  sessionId: string | null;
  error?: string;
};
export type Dispatch = (request: DispatchRequest) => Promise<DispatchResult>;

type StepRecord = {
  status: "completed" | "failed" | "skipped";
  output?: unknown;
  error?: string;
  sessionId?: string | null;
  dispatches?: number;
  retries?: number;
  schemaRetries?: number;
  ms?: number;
};

export type RunResult = {
  runId: string;
  status: "completed" | "failed";
  output?: unknown;
  error?: string;
  dispatches: number;
  steps: Record<string, StepRecord>;
};

class StepFailure extends Error {}

type Run = {
  dispatch: Dispatch;
  limits: Limits;
  result: RunResult;
  save(): Promise<void>;
  log(message: string): void;
};

type Frame = {
  program: Program;
  scope: Scope;
  sessions: Map<string, string>;
  depth: number;
};

async function evaluate(frame: Frame, source: string, scope = frame.scope) {
  const compiled = frame.program.compiled.get(source);
  if (!compiled) throw new Error(`Expression was not compiled: ${source}`);
  return compiled.evaluate(scope);
}

async function render(frame: Frame, template: string, scope: Scope) {
  let prompt = "";
  for (const part of templateParts(template)) {
    if (typeof part === "string") prompt += part;
    else {
      const value = await evaluate(frame, part.source, scope);
      prompt += typeof value === "string" ? value : JSON.stringify(value);
    }
  }
  return prompt;
}

async function callAgent(
  run: Run,
  frame: Frame,
  step: AgentStep,
  path: string,
  scope: Scope,
  sessionId: string | undefined,
): Promise<StepRecord> {
  const started = Date.now();
  const record: StepRecord = {
    status: "failed",
    dispatches: 0,
    retries: 0,
    schemaRetries: 0,
  };
  const send = async (prompt: string, session?: string) => {
    if (run.result.dispatches >= run.limits.maxDispatches)
      throw new Error(
        `The workflow reached its limit of ${run.limits.maxDispatches} dispatches.`,
      );
    run.result.dispatches += 1;
    record.dispatches = (record.dispatches ?? 0) + 1;
    return run.dispatch({
      target: step.agent,
      prompt,
      sessionId: session,
      model: step.model,
      effort: step.effort,
      requestId: `${path}.${record.dispatches}`.replace(/[^\w.-]/g, "_"),
    });
  };
  const brief =
    (await render(frame, step.prompt, scope)) +
    (step.output ? schemaBrief(step.output) : "");
  try {
    for (;;) {
      let reply = await send(brief, sessionId);
      let complaint: string | undefined;
      while (reply.ok && step.output) {
        const found = extractJson(reply.text);
        const errors = found
          ? schemaErrors(found.value, step.output)
          : ["The reply contains no JSON value."];
        if (found && !errors.length) {
          record.output = found.value;
          break;
        }
        complaint = `Reply does not match the output schema: ${errors.join("; ")}`;
        if (
          (record.schemaRetries ?? 0) >= run.limits.schemaRetries ||
          !reply.sessionId
        ) {
          reply = { ...reply, ok: false, error: complaint };
          break;
        }
        record.schemaRetries = (record.schemaRetries ?? 0) + 1;
        run.log(`${path} schema retry ${record.schemaRetries}`);
        const session = reply.sessionId;
        reply = await send(
          `${complaint}.\nSend the corrected JSON value only.`,
          session,
        );
      }
      record.sessionId = reply.sessionId;
      if (reply.ok) {
        if (!step.output) record.output = reply.text;
        record.status = "completed";
        break;
      }
      record.error = reply.error ?? "The dispatch failed.";
      // A schema mismatch already had its own correction rounds.
      if (complaint || (record.retries ?? 0) >= run.limits.retries) break;
      record.retries = (record.retries ?? 0) + 1;
      run.log(`${path} retry ${record.retries}: ${record.error}`);
    }
  } catch (error) {
    record.error = (error as Error).message;
  }
  record.ms = Date.now() - started;
  return record;
}

async function runSteps(
  run: Run,
  frame: Frame,
  steps: Record<string, Step>,
  prefix: string,
) {
  for (const [id, step] of Object.entries(steps)) {
    const path = `${prefix}${id}`;
    const finish = async (record: StepRecord) => {
      run.result.steps[path] = record;
      run.log(`${path} ${record.status}`);
      await run.save();
      if (record.status === "failed")
        throw new StepFailure(`${path}: ${record.error}`);
      frame.scope[id] = record.output ?? null;
    };
    const started = Date.now();
    try {
      if (step.when !== undefined && !(await evaluate(frame, step.when))) {
        await finish({ status: "skipped" });
        continue;
      }
      const kind = stepKind(step);
      if (kind === "transform") {
        const output = await evaluate(frame, (step as TransformStep).transform);
        await finish({ status: "completed", output });
      } else if (kind === "agent") {
        const agent = step as AgentStep;
        if (agent.spread === undefined) {
          const source = agent.session === "keep" ? id : agent.session;
          const sessionId =
            source === undefined ? undefined : frame.sessions.get(source);
          if (source !== undefined && source !== id && !sessionId)
            throw new Error(`Step ${source} has no session to follow up in.`);
          const record = await callAgent(
            run,
            frame,
            agent,
            path,
            frame.scope,
            sessionId,
          );
          if (record.sessionId) frame.sessions.set(id, record.sessionId);
          await finish(record);
        } else {
          const items = await evaluate(frame, agent.spread);
          if (!Array.isArray(items))
            throw new Error("spread needs an expression that yields an array.");
          if (items.length > run.limits.maxSpread)
            throw new Error(
              `spread over ${items.length} items exceeds the limit of ${run.limits.maxSpread}.`,
            );
          const output: unknown[] = new Array(items.length);
          let next = 0;
          let failed = 0;
          const worker = async () => {
            while (next < items.length) {
              const index = next++;
              const record = await callAgent(
                run,
                frame,
                agent,
                `${path}[${index}]`,
                { ...frame.scope, item: items[index], index },
                undefined,
              );
              run.result.steps[`${path}[${index}]`] = record;
              run.log(`${path}[${index}] ${record.status}`);
              await run.save();
              // A failed branch stays in the join as an error marker.
              if (record.status === "failed") failed += 1;
              output[index] =
                record.status === "failed"
                  ? { error: record.error }
                  : record.output;
            }
          };
          await Promise.all(
            Array.from(
              {
                length: Math.min(
                  Math.max(run.limits.concurrency, 1),
                  items.length,
                ),
              },
              worker,
            ),
          );
          await finish(
            items.length && failed === items.length
              ? { status: "failed", error: "Every spread branch failed." }
              : { status: "completed", output, ms: Date.now() - started },
          );
        }
      } else if (kind === "repeat") {
        const { repeat, steps: inner } = step as RepeatStep;
        let count = 0;
        let done = false;
        // Round one may name a step that has not run yet.
        for (const name of Object.keys(inner)) frame.scope[name] = null;
        while (!done && count < repeat.max) {
          count += 1;
          frame.scope.round = count;
          await runSteps(run, frame, inner, `${path}#${count}.`);
          done = Boolean(await evaluate(frame, repeat.until));
        }
        const last = Object.fromEntries(
          Object.keys(inner).map((name) => [name, frame.scope[name] ?? null]),
        );
        for (const name of ["round", ...Object.keys(inner)])
          delete frame.scope[name];
        await finish({ status: "completed", output: { count, done, last } });
      } else {
        if (frame.depth >= maxDepth)
          throw new Error(`Workflows nest at most ${maxDepth} levels deep.`);
        // The sub-workflow reads this workflow's values and shares its limits.
        const program = await loadGraph(
          await evaluate(frame, (step as SubStep).workflow),
          Object.keys(frame.scope),
        );
        const child: Frame = {
          program,
          scope: { ...frame.scope },
          sessions: new Map(),
          depth: frame.depth + 1,
        };
        await runSteps(run, child, program.graph.steps, `${path}/`);
        const output = program.graph.output
          ? await evaluate(child, program.graph.output)
          : Object.fromEntries(
              Object.keys(program.graph.steps).map((name) => [
                name,
                child.scope[name],
              ]),
            );
        await finish({ status: "completed", output });
      }
    } catch (error) {
      if (error instanceof StepFailure) throw error;
      await finish({ status: "failed", error: (error as Error).message });
    }
  }
}

export async function runWorkflow(
  program: Program,
  inputs: Record<string, unknown>,
  options: {
    dispatch: Dispatch;
    runId?: string;
    save?: (result: RunResult) => Promise<void>;
    log?: (message: string) => void;
  },
): Promise<RunResult> {
  const result: RunResult = {
    runId: options.runId ?? `wf-${randomUUID()}`,
    status: "failed",
    dispatches: 0,
    steps: {},
  };
  const run: Run = {
    dispatch: options.dispatch,
    limits: program.graph.limits,
    result,
    save: async () => options.save?.(result),
    log: options.log ?? (() => {}),
  };
  const frame: Frame = {
    program,
    scope: { inputs },
    sessions: new Map(),
    depth: 0,
  };
  try {
    await runSteps(run, frame, program.graph.steps, "");
    const { inputs: _inputs, ...values } = frame.scope;
    result.output = program.graph.output
      ? await evaluate(frame, program.graph.output)
      : values;
    result.status = "completed";
  } catch (error) {
    result.error = (error as Error).message;
  }
  await run.save();
  return result;
}

// ---------------------------------------------------------------------------
// CLI

function readInputs(graph: Graph, pairs: string[]) {
  const inputs: Record<string, unknown> = {};
  for (const pair of pairs) {
    const split = pair.indexOf("=");
    const name = pair.slice(0, split);
    const type = graph.inputs[name];
    if (split < 1 || !type)
      throw new Error(`--input ${pair} names no declared input.`);
    const value = pair.slice(split + 1);
    if (type === "string") inputs[name] = value;
    else {
      try {
        inputs[name] = JSON.parse(value);
      } catch {}
      if (type !== "json" && typeof inputs[name] !== type)
        throw new Error(`--input ${name} needs a ${type}.`);
    }
  }
  const missing = Object.keys(graph.inputs).filter((name) => !(name in inputs));
  if (missing.length)
    throw new Error(`Missing --input for ${missing.join(", ")}.`);
  return inputs;
}

/** Run every agent step as a child `taube dispatch` under one dispatcher. */
function cliDispatch(runId: string, shared: string[], cwd: string): Dispatch {
  return async ({ target, prompt, sessionId, model, effort, requestId }) => {
    const args =
      sessionId === undefined
        ? [target, "--request-id", requestId, "--cwd", cwd]
        : ["--session", sessionId];
    if (sessionId === undefined && model) args.push("--model", model);
    if (sessionId === undefined && effort) args.push("--effort", effort);
    const child = spawn(
      process.execPath,
      [
        ...process.execArgv,
        process.argv[1],
        "dispatch",
        ...args,
        "--output",
        "json",
        "--dispatcher",
        runId,
        ...shared,
      ],
      { stdio: ["pipe", "pipe", "pipe"], env: taubeChildEnv() },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
    const [stdout, stderr, code] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      new Promise<number | null>((done) => {
        child.on("error", () => done(null));
        child.on("close", done);
      }),
    ]);
    let result: Record<string, unknown> = {};
    try {
      result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    } catch {}
    const ok = code === 0 && result.status === "completed";
    return {
      ok,
      text: String(result.finalResponse ?? result.text ?? ""),
      sessionId: typeof result.sessionId === "string" ? result.sessionId : null,
      error: ok
        ? undefined
        : String(
            result.error ??
              (stderr.trim().split("\n").at(-1) || `dispatch exited ${code}`),
          ),
    };
  };
}

export async function workflowCommand(args: string[], help: string) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...callerOptions,
      ...permissionModeOptions,
      input: { type: "string", multiple: true },
      cwd: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  const [command, file] = positionals;
  if ((command !== "run" && command !== "plan") || positionals.length !== 2)
    throw new Error(
      "Usage: taube workflow (run | plan) (FILE | -) [--input NAME=VALUE ...]",
    );
  const source =
    file === "-" ? await text(process.stdin) : await readFile(file, "utf8");
  let program: Program;
  try {
    program = await loadGraph(JSON.parse(source));
  } catch (error) {
    const problems =
      error instanceof WorkflowError
        ? error.problems
        : [{ path: "", message: `Invalid JSON: ${(error as Error).message}` }];
    console.log(JSON.stringify({ ok: false, problems }, null, 2));
    return 1;
  }
  if (command === "plan") {
    console.log(JSON.stringify(plan(program), null, 2));
    return 0;
  }
  const inputs = readInputs(program.graph, values.input ?? []);
  const shared: string[] = [];
  const mode = parsePermissionMode(values["permission-mode"]);
  if (mode) shared.push("--permission-mode", mode);
  for (const name of ["caller-harness", "caller-session-id"] as const) {
    for (const value of values[name] ?? []) shared.push(`--${name}`, value);
  }
  const runId = `wf-${randomUUID()}`;
  const directory = join(taubeHome(), "workflows");
  await mkdir(directory, { recursive: true });
  const journal = join(directory, `${runId}.json`);
  let writing = Promise.resolve();
  const result = await runWorkflow(program, inputs, {
    runId,
    dispatch: cliDispatch(runId, shared, resolve(values.cwd ?? ".")),
    log: (message) => console.error(`taube: workflow ${message}`),
    save: (state) => {
      const snapshot = JSON.stringify(
        { ...state, inputs, workflow: JSON.parse(source) },
        null,
        2,
      );
      writing = writing.then(() => writeFile(journal, snapshot));
      return writing;
    },
  });
  console.log(JSON.stringify({ ...result, journal }, null, 2));
  return result.status === "completed" ? 0 : 1;
}
