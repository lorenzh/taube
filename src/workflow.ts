// biome-ignore-all lint/suspicious/noTemplateCurlyInString: workflow prompts use ${} placeholders.
// Prototype workflow engine, second version. It follows
// docs/concepts/workflow-engine.md. A workflow is a JSON graph of steps;
// agent steps are Taube dispatches, everything else is control flow or a
// JSONata expression.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { callerOptions } from "./caller.ts";
import { taubeChildEnv, taubeHome } from "./home.ts";
import { permissionModeOptions } from "./permission.ts";
import {
  added,
  builtins,
  type Expr,
  expressionSource,
  isFunction,
  parseExpr,
  removed,
  templateParts,
  truthy,
} from "./workflow-expr.ts";

type Schema = Record<string, unknown>;
export type Problem = { path: string; rule: string; message: string };

type Common = { when?: unknown };
type AgentStep = Common & {
  prompt: string;
  agent?: string;
  schema?: Schema;
  continue?: string;
  spread?: unknown;
  minOk?: number;
  model?: string;
  effort?: string;
  readOnly?: boolean;
  timeout?: number;
};
type TransformStep = Common & { transform: unknown };
type LoopStep = Common & {
  repeat: {
    max: number;
    until?: unknown;
    state?: { init: unknown; next?: unknown };
  };
  steps: Record<string, Step>;
};
type SubStep = Common & { workflow: unknown; readOnly?: boolean };
type Step = AgentStep | TransformStep | LoopStep | SubStep;
type Kind = "agent" | "transform" | "loop" | "workflow";

/** Default and engine maximum per limit. Times are in seconds. */
const limitTable = {
  maxDispatches: [50, 200],
  concurrency: [4, 8],
  maxSpread: [20, 50],
  maxRounds: [5, 20],
  retries: [1, 3],
  schemaRetries: [2, 5],
  stepTimeout: [1800, 7200],
  runTimeout: [7200, 28800],
} as const;
type Limits = Record<keyof typeof limitTable, number>;
const atLeastOne = [
  "maxDispatches",
  "concurrency",
  "maxSpread",
  "maxRounds",
  "stepTimeout",
  "runTimeout",
];

const bounds = {
  steps: 200,
  executions: 10_000,
  loopDepth: 3,
  subDepth: 2,
  valueBytes: 1024 * 1024,
  spreadBytes: 8 * 1024 * 1024,
  promptBytes: 256 * 1024,
  evalMs: 1000,
  journalBytes: 256 * 1024 * 1024,
};

export type Graph = {
  inputs: Record<string, { type: string; default?: unknown }>;
  limits: Limits;
  define: [string, string][];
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
// Strict JSON: like JSON.parse, but a duplicate key is an error.

export function parseStrict(source: string): unknown {
  let at = 0;
  const fail = (message: string): never => {
    throw new Error(`${message} at position ${at}.`);
  };
  const space = () => {
    while (/[ \t\r\n]/.test(source[at] ?? "")) at++;
  };
  const string = () => {
    const start = at++;
    while (at < source.length && source[at] !== '"')
      at += source[at] === "\\" ? 2 : 1;
    if (at >= source.length) fail("Unclosed string");
    at++;
    return JSON.parse(source.slice(start, at)) as string;
  };
  const value = (): unknown => {
    space();
    const char = source[at];
    if (char === "{") {
      at++;
      const object: Record<string, unknown> = Object.create(null);
      space();
      if (source[at] === "}") at++;
      else
        for (;;) {
          space();
          if (source[at] !== '"') fail("Expected a key");
          const key = string();
          if (key in object) fail(`Duplicate key ${JSON.stringify(key)}`);
          space();
          if (source[at++] !== ":") fail("Expected a colon");
          object[key] = value();
          space();
          const next = source[at++];
          if (next === "}") break;
          if (next !== ",") fail("Expected a comma or a closing brace");
        }
      return { ...object };
    }
    if (char === "[") {
      at++;
      const list: unknown[] = [];
      space();
      if (source[at] === "]") at++;
      else
        for (;;) {
          list.push(value());
          space();
          const next = source[at++];
          if (next === "]") break;
          if (next !== ",") fail("Expected a comma or a closing bracket");
        }
      return list;
    }
    if (char === '"') return string();
    const literal =
      /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
        source.slice(at, at + 400),
      );
    if (!literal) return fail("Unexpected text");
    at += literal[0].length;
    const parsed = JSON.parse(literal[0]);
    if (typeof parsed === "number" && !Number.isFinite(parsed))
      fail("Number out of range");
    return parsed;
  };
  const result = value();
  space();
  if (at < source.length) fail("Unexpected text after the JSON value");
  return result;
}

// ---------------------------------------------------------------------------
// Output schemas

const schemaKeywords = [
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "description",
];
const schemaTypes = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
];

/** Problems of a schema that uses anything outside the supported subset. */
export function schemaProblems(schema: unknown, path: string): string[] {
  if (!isObject(schema)) return [`${path} must be a schema object.`];
  const found: string[] = [];
  for (const key of Object.keys(schema)) {
    if (!schemaKeywords.includes(key))
      found.push(
        `${path}.${key} is not supported. Supported: ${schemaKeywords.join(", ")}.`,
      );
  }
  for (const type of schema.type === undefined ? [] : [schema.type].flat()) {
    if (!schemaTypes.includes(type as string))
      found.push(`${path}.type has the unknown type ${JSON.stringify(type)}.`);
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum))
    found.push(`${path}.enum must be an array.`);
  if (
    schema.required !== undefined &&
    !(
      Array.isArray(schema.required) &&
      schema.required.every((name) => typeof name === "string")
    )
  )
    found.push(`${path}.required must be an array of names.`);
  for (const key of [
    "minItems",
    "maxItems",
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
  ]) {
    if (schema[key] !== undefined && typeof schema[key] !== "number")
      found.push(`${path}.${key} must be a number.`);
  }
  if (schema.properties !== undefined) {
    if (!isObject(schema.properties))
      found.push(`${path}.properties must be an object.`);
    else
      for (const [name, child] of Object.entries(schema.properties))
        found.push(...schemaProblems(child, `${path}.properties.${name}`));
  }
  if (schema.items !== undefined)
    found.push(...schemaProblems(schema.items, `${path}.items`));
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean"
  )
    found.push(
      ...schemaProblems(
        schema.additionalProperties,
        `${path}.additionalProperties`,
      ),
    );
  return found;
}

function kindOf(value: unknown) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return Number.isInteger(value) ? "integer" : typeof value;
}

/** Faults of a value against a schema of the supported subset. */
export function schemaErrors(value: unknown, schema: Schema, path = "$") {
  const errors: string[] = [];
  const kind = kindOf(value);
  const types =
    schema.type === undefined ? undefined : [schema.type].flat().map(String);
  if (
    types &&
    !types.includes(kind) &&
    !(kind === "integer" && types.includes("number"))
  )
    return [`${path} must be ${types.join(" or ")}, got ${kind}`];
  const same = (other: unknown) =>
    JSON.stringify(other) === JSON.stringify(value);
  if (Array.isArray(schema.enum) && !schema.enum.some(same))
    errors.push(`${path} must be one of ${JSON.stringify(schema.enum)}`);
  if ("const" in schema && !same(schema.const))
    errors.push(`${path} must be ${JSON.stringify(schema.const)}`);
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum)
      errors.push(`${path} must be at least ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum)
      errors.push(`${path} must be at most ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength)
      errors.push(`${path} needs at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength)
      errors.push(`${path} allows at most ${schema.maxLength} characters`);
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const name of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, name))
        errors.push(`${path}.${name} is required`);
    }
    for (const [name, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, name))
        errors.push(
          ...schemaErrors(child, properties[name] as Schema, `${path}.${name}`),
        );
      else if (schema.additionalProperties === false)
        errors.push(`${path}.${name} is not allowed`);
      else if (isObject(schema.additionalProperties))
        errors.push(
          ...schemaErrors(
            child,
            schema.additionalProperties,
            `${path}.${name}`,
          ),
        );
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

/** The smallest value that matches a schema, for stub runs. */
function stubValue(schema: Schema): unknown {
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const type = [schema.type].flat()[0];
  if (type === "object" || (type === undefined && schema.properties)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    return Object.fromEntries(
      (Array.isArray(schema.required) ? schema.required : []).map((name) => [
        name,
        stubValue(isObject(properties[name]) ? properties[name] : {}),
      ]),
    );
  }
  if (type === "array")
    return Array.from({ length: Number(schema.minItems ?? 0) }, () =>
      stubValue(isObject(schema.items) ? schema.items : {}),
    );
  if (type === "number" || type === "integer")
    return Number(schema.minimum ?? 0);
  if (type === "boolean") return false;
  if (type === "null") return null;
  return "stub".padEnd(Number(schema.minLength ?? 0), "-");
}

/** The top-level JSON objects and arrays in a reply, in order. */
export function jsonCandidates(reply: string): unknown[] {
  const found: unknown[] = [];
  // An opener that never closes costs one scan to the end of the reply.
  let unclosed = 0;
  let at = 0;
  while (at < reply.length) {
    if (reply[at] !== "{" && reply[at] !== "[") {
      at++;
      continue;
    }
    let depth = 0;
    let inString = false;
    let end = at;
    for (; end < reply.length; end++) {
      const char = reply[end];
      if (inString) {
        if (char === "\\") end++;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === "{" || char === "[") depth++;
      else if ((char === "}" || char === "]") && --depth === 0) break;
    }
    if (depth !== 0) {
      if (++unclosed > 50) break;
      at++;
      continue;
    }
    // A balanced span that is not JSON is skipped as a whole, so a fragment
    // inside prose or inside a broken value is never taken.
    try {
      found.push(parseStrict(reply.slice(at, end + 1)));
    } catch {}
    at = end + 1;
  }
  return found;
}

function schemaBrief(schema: Schema) {
  return `\n\nEnd your reply with one JSON value that matches this JSON Schema. Put nothing after it.\n${JSON.stringify(schema)}`;
}

// ---------------------------------------------------------------------------
// Checking a workflow before it runs

const idPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const reservedIds = [
  "inputs",
  "item",
  "index",
  "round",
  "state",
  "__proto__",
  "constructor",
  "prototype",
];
const stepKeys: Record<Kind, readonly string[]> = {
  agent: [
    "prompt",
    "agent",
    "schema",
    "continue",
    "spread",
    "minOk",
    "model",
    "effort",
    "readOnly",
    "timeout",
    "when",
  ],
  transform: ["transform", "when"],
  loop: ["repeat", "steps", "when"],
  workflow: ["workflow", "readOnly", "when"],
};
const kindKeys = {
  prompt: "agent",
  transform: "transform",
  repeat: "loop",
  workflow: "workflow",
} as const;

function stepKind(step: unknown): Kind | undefined {
  if (!isObject(step)) return undefined;
  const kinds = (Object.keys(kindKeys) as (keyof typeof kindKeys)[]).filter(
    (key) => Object.hasOwn(step, key),
  );
  return kinds.length === 1 ? kindKeys[kinds[0]] : undefined;
}

export type Program = {
  graph: Graph;
  exprs: Map<string, Expr>;
  targets: string[];
  /** Agent steps by ID, with the target they run on. */
  agents: Map<
    string,
    { target: string; readOnly: boolean; spread: boolean; inLoop: boolean }
  >;
};

/** What a sub-workflow inherits from the workflow that produced it. */
type Outer = {
  names: string[];
  targets: string[];
  defines: string[];
  loopDepth: number;
  limits: Limits;
};

export type CheckOptions = {
  /** Whether a target name is known locally. Default: every name is. */
  knownTarget?: (name: string) => boolean | Promise<boolean>;
  outer?: Outer;
};

export async function loadGraph(
  raw: unknown,
  options: CheckOptions = {},
): Promise<Program> {
  const { outer } = options;
  const problems: Problem[] = [];
  const problem = (path: string, rule: string, message: string) =>
    problems.push({ path, rule, message });
  if (!isObject(raw) || !isObject(raw.steps) || !Object.keys(raw.steps).length)
    throw new WorkflowError([
      {
        path: "steps",
        rule: "steps",
        message: "A workflow needs a non-empty steps object.",
      },
    ]);
  const topKeys = outer
    ? ["steps", "output"]
    : ["version", "inputs", "limits", "define", "steps", "output"];
  for (const key of Object.keys(raw)) {
    if (!topKeys.includes(key))
      problem(
        key,
        "unknown-key",
        outer
          ? `A sub-workflow has only steps and output; it shares inputs, limits and define with the outer workflow.`
          : `Unknown key. Allowed: ${topKeys.join(", ")}.`,
      );
  }
  if (!outer && raw.version !== 1)
    problem("version", "version", 'Write "version": 1.');

  const inputs: Graph["inputs"] = {};
  if (raw.inputs !== undefined && !isObject(raw.inputs))
    problem("inputs", "inputs", "inputs must be an object of NAME: type.");
  for (const [name, spec] of Object.entries(
    isObject(raw.inputs) ? raw.inputs : {},
  )) {
    const type = isObject(spec) ? spec.type : spec;
    if (!idPattern.test(name) || reservedIds.includes(name))
      problem(
        `inputs.${name}`,
        "input-name",
        "An input name is an identifier.",
      );
    else if (!["string", "number", "boolean", "json"].includes(type as string))
      problem(
        `inputs.${name}`,
        "input-type",
        "Use string, number, boolean or json.",
      );
    else if (
      isObject(spec) &&
      "default" in spec &&
      type !== "json" &&
      typeof spec.default !== type
    )
      problem(
        `inputs.${name}`,
        "input-default",
        `The default must be a ${type}.`,
      );
    else
      inputs[name] = {
        type: type as string,
        ...(isObject(spec) && "default" in spec
          ? { default: spec.default }
          : {}),
      };
  }

  const limits =
    outer?.limits ??
    (Object.fromEntries(
      Object.entries(limitTable).map(([name, [initial]]) => [name, initial]),
    ) as Limits);
  if (raw.limits !== undefined && !isObject(raw.limits))
    problem("limits", "limits", "limits must be an object.");
  for (const [name, value] of Object.entries(
    isObject(raw.limits) ? raw.limits : {},
  )) {
    const entry = limitTable[name as keyof Limits];
    const least = atLeastOne.includes(name) ? 1 : 0;
    if (!entry)
      problem(
        `limits.${name}`,
        "limit-name",
        `Unknown limit. Limits: ${Object.keys(limitTable).join(", ")}.`,
      );
    else if (!Number.isInteger(value) || (value as number) < least)
      problem(
        `limits.${name}`,
        "limit-value",
        `Needs a whole number from ${least}.`,
      );
    else if ((value as number) > entry[1])
      problem(`limits.${name}`, "limit-maximum", `The maximum is ${entry[1]}.`);
    else limits[name as keyof Limits] = value as number;
  }

  const exprs = new Map<string, Expr>();
  const define: [string, string][] = [];
  const defined = [...(outer?.defines ?? [])];
  if (raw.define !== undefined && !isObject(raw.define))
    problem("define", "define", "define must be an object of NAME: function.");
  for (const [name, body] of Object.entries(
    isObject(raw.define) ? raw.define : {},
  )) {
    const path = `define.${name}`;
    const source = expressionSource(body);
    if (
      !idPattern.test(name) ||
      reservedIds.includes(name) ||
      builtins.has(name) ||
      removed.includes(name) ||
      added.includes(name)
    )
      problem(
        path,
        "define-name",
        "A define name is an identifier that is not reserved and not a built-in function.",
      );
    else if (!source) problem(path, "expression", "Needs a JSONata function.");
    else {
      try {
        const parsed = parseExpr(source);
        if (!isFunction(source))
          problem(
            path,
            "define-function",
            "A define entry is one function: function($a, ...) { ... }.",
          );
        for (const ref of parsed.refs) {
          if (
            !builtins.has(ref) &&
            !added.includes(ref) &&
            !defined.includes(ref)
          )
            problem(
              path,
              "define-scope",
              `Reads $${ref}. A define function reads only its parameters, built-ins and define entries before it; pass the value as a parameter.`,
            );
        }
        define.push([name, source]);
      } catch (error) {
        problem(
          path,
          "expression",
          `Invalid JSONata: ${(error as Error).message}`,
        );
      }
    }
    defined.push(name);
  }

  function expression(path: string, value: unknown, scope: readonly string[]) {
    const source = expressionSource(value);
    if (!source) {
      problem(
        path,
        "expression",
        "Needs a JSONata expression: a string, or an array of lines.",
      );
      return undefined;
    }
    try {
      const parsed = parseExpr(source);
      exprs.set(source, parsed);
      for (const name of parsed.bare)
        problem(
          path,
          "bare-name",
          `${name} is a bare name and reads nothing here. Write $${name} for a step or a variable, or '${name}' for a text.`,
        );
      // $round is a JSONata function; as a value it is the round counter.
      if (parsed.values.includes("round") && !scope.includes("round"))
        problem(
          path,
          "unknown-name",
          "$round is the round counter only inside a loop; here it is the JSONata function.",
        );
      for (const ref of parsed.refs) {
        if (removed.includes(ref))
          problem(
            path,
            "removed-function",
            `$${ref} is not available in a workflow.`,
          );
        else if (
          !builtins.has(ref) &&
          !added.includes(ref) &&
          !defined.includes(ref) &&
          !scope.includes(ref)
        )
          problem(
            path,
            "unknown-name",
            `Reads $${ref}, which is not in scope here. In scope: ${scope.map((name) => `$${name}`).join(", ")}.`,
          );
      }
      if (!outer)
        for (const name of parsed.inputs) {
          if (!Object.hasOwn(inputs, name))
            problem(
              path,
              "unknown-input",
              `Reads $inputs.${name}, which is not a declared input.`,
            );
        }
      return parsed;
    } catch (error) {
      problem(
        path,
        "expression",
        `Invalid JSONata: ${(error as Error).message}`,
      );
      return undefined;
    }
  }

  const agents: Program["agents"] = new Map();
  const targets = new Set<string>();
  const seen = new Set<string>();
  let count = 0;
  async function level(
    steps: Record<string, unknown>,
    prefix: string,
    scope: string[],
    loopDepth: number,
  ) {
    for (const [id, step] of Object.entries(steps)) {
      const path = `${prefix}${id}`;
      count += 1;
      if (
        !idPattern.test(id) ||
        reservedIds.includes(id) ||
        builtins.has(id) ||
        removed.includes(id) ||
        added.includes(id) ||
        defined.includes(id)
      )
        problem(
          path,
          "step-id",
          "A step ID is an identifier that is not reserved (inputs, item, index, round, state) and not the name of a function, because its value is read as $ID.",
        );
      if (seen.has(id) || outer?.names.includes(id))
        problem(
          path,
          "duplicate-id",
          outer?.names.includes(id)
            ? "A step ID in a sub-workflow must differ from every name of the outer workflow."
            : "Step IDs are unique in the whole workflow, nested steps included.",
        );
      seen.add(id);
      const kind = stepKind(step);
      if (!kind || !isObject(step)) {
        problem(
          path,
          "step-kind",
          "A step has exactly one of prompt, transform, repeat, workflow.",
        );
        continue;
      }
      for (const key of Object.keys(step)) {
        if (!stepKeys[kind].includes(key))
          problem(
            `${path}.${key}`,
            "unknown-key",
            `Unknown key for this step. Allowed: ${stepKeys[kind].join(", ")}.`,
          );
      }
      if (step.when !== undefined) expression(`${path}.when`, step.when, scope);
      if (kind === "transform")
        expression(`${path}.transform`, step.transform, scope);
      if (kind === "workflow")
        expression(`${path}.workflow`, step.workflow, scope);
      if (kind === "agent") {
        const spread = step.spread !== undefined;
        if (spread) expression(`${path}.spread`, step.spread, scope);
        const inner = spread ? [...scope, "item", "index"] : scope;
        // A prompt may be written as lines, like an expression.
        if (
          Array.isArray(step.prompt) &&
          step.prompt.every((line: unknown) => typeof line === "string")
        )
          step.prompt = step.prompt.join("\n");
        if (typeof step.prompt !== "string" || !step.prompt.trim())
          problem(
            `${path}.prompt`,
            "prompt",
            "Needs a prompt: a text, or an array of lines.",
          );
        else {
          try {
            for (const part of templateParts(step.prompt)) {
              if (typeof part !== "string")
                expression(`${path}.prompt`, part.source, inner);
            }
          } catch (error) {
            problem(`${path}.prompt`, "prompt", (error as Error).message);
          }
        }
        if (step.schema !== undefined) {
          for (const message of schemaProblems(step.schema, `${path}.schema`))
            problem(`${path}.schema`, "schema", message);
          const root = isObject(step.schema) ? step.schema.type : undefined;
          if (root !== "object" && root !== "array")
            problem(
              `${path}.schema`,
              "schema-root",
              'The schema needs "type": "object" or "type": "array" at its root.',
            );
        }
        for (const key of ["model", "effort"]) {
          if (step[key] !== undefined && typeof step[key] !== "string")
            problem(`${path}.${key}`, "type", `${key} is a string.`);
        }
        if (step.readOnly !== undefined && typeof step.readOnly !== "boolean")
          problem(`${path}.readOnly`, "type", "readOnly is true or false.");
        if (
          step.timeout !== undefined &&
          (!Number.isInteger(step.timeout) ||
            (step.timeout as number) < 1 ||
            (step.timeout as number) > limits.stepTimeout)
        )
          problem(
            `${path}.timeout`,
            "timeout",
            `timeout is a number of seconds from 1 to limits.stepTimeout (${limits.stepTimeout}).`,
          );
        if (
          step.minOk !== undefined &&
          (!spread ||
            !Number.isInteger(step.minOk) ||
            (step.minOk as number) < 0)
        )
          problem(
            `${path}.minOk`,
            "min-ok",
            "minOk is a whole number from 0 and needs spread.",
          );
        const follows = step.continue;
        let target = typeof step.agent === "string" ? step.agent : "";
        if (follows !== undefined && follows !== id) {
          const source =
            typeof follows === "string" ? agents.get(follows) : undefined;
          if (!source || source.spread)
            problem(
              `${path}.continue`,
              "continue",
              "continue names this step itself or an earlier agent step without spread in the same workflow.",
            );
          else target = source.target;
          for (const key of ["agent", "model", "effort"]) {
            if (step[key] !== undefined)
              problem(
                `${path}.${key}`,
                "continue-inherits",
                `A step that continues another step inherits ${key} from that conversation. Remove it.`,
              );
          }
        } else {
          if (typeof step.agent !== "string" || !step.agent.trim())
            problem(
              `${path}.agent`,
              "agent",
              "Needs a target ID, unless continue names another step.",
            );
          else if (outer && !outer.targets.includes(step.agent))
            problem(
              `${path}.agent`,
              "target",
              `A sub-workflow uses only targets of the outer workflow: ${outer.targets.join(", ")}.`,
            );
          else if (
            options.knownTarget &&
            !(await options.knownTarget(step.agent))
          )
            problem(
              `${path}.agent`,
              "target",
              `Target ${JSON.stringify(step.agent)} is unknown or not installed. See taube surfaces; install with taube install.`,
            );
          if (follows === id && loopDepth === 0)
            problem(
              `${path}.continue`,
              "continue",
              "A step continues itself only inside a loop.",
            );
        }
        if (follows !== undefined && spread)
          problem(
            `${path}.continue`,
            "continue",
            "A step with spread opens a fresh conversation per element.",
          );
        if (target) targets.add(target);
        agents.set(id, {
          target,
          readOnly: step.readOnly === true,
          spread,
          inLoop: loopDepth > 0,
        });
      }
      if (kind === "loop") {
        const { repeat, steps: inner } = step;
        if (loopDepth + 1 > bounds.loopDepth)
          problem(
            path,
            "loop-depth",
            `Loops nest at most ${bounds.loopDepth} deep.`,
          );
        if (!isObject(repeat)) {
          problem(`${path}.repeat`, "repeat", "repeat is an object with max.");
        } else {
          for (const key of Object.keys(repeat)) {
            if (!["max", "until", "state"].includes(key))
              problem(
                `${path}.repeat.${key}`,
                "unknown-key",
                "Unknown key. Allowed: max, until, state.",
              );
          }
          if (
            !Number.isInteger(repeat.max) ||
            (repeat.max as number) < 1 ||
            (repeat.max as number) > limits.maxRounds
          )
            problem(
              `${path}.repeat.max`,
              "repeat-max",
              `max is a whole number from 1 to limits.maxRounds (${limits.maxRounds}).`,
            );
        }
        const state = isObject(repeat) ? repeat.state : undefined;
        if (state !== undefined) {
          if (!isObject(state) || state.init === undefined)
            problem(
              `${path}.repeat.state`,
              "state",
              "state is { init, next }; init is required.",
            );
          else {
            for (const key of Object.keys(state)) {
              if (key !== "init" && key !== "next")
                problem(
                  `${path}.repeat.state.${key}`,
                  "unknown-key",
                  "Unknown key. Allowed: init, next.",
                );
            }
            expression(`${path}.repeat.state.init`, state.init, scope);
          }
        }
        if (!isObject(inner) || !Object.keys(inner).length)
          problem(`${path}.steps`, "steps", "Needs a non-empty steps object.");
        else {
          const names = [...scope, "round", ...(state ? ["state"] : [])];
          await level(inner, `${path}.steps.`, names, loopDepth + 1);
          // After the round, next and until read every inner step.
          if (isObject(state) && state.next !== undefined)
            expression(`${path}.repeat.state.next`, state.next, names);
          if (isObject(repeat) && repeat.until !== undefined)
            expression(`${path}.repeat.until`, repeat.until, names);
          // Inner values are visible afterwards only through `last`.
          for (const name of Object.keys(inner)) {
            const at = names.lastIndexOf(name);
            if (at >= 0) names.splice(at, 1);
          }
        }
      }
      scope.push(id);
    }
  }
  const names = ["inputs", ...(outer?.names ?? [])];
  await level(raw.steps, "steps.", names, outer?.loopDepth ?? 0);
  if (count > bounds.steps)
    problem(
      "steps",
      "step-count",
      `At most ${bounds.steps} steps in one file.`,
    );
  if (raw.output !== undefined) expression("output", raw.output, names);
  if (problems.length) throw new WorkflowError(problems);
  return {
    graph: {
      inputs,
      limits,
      define,
      steps: raw.steps as Graph["steps"],
      output: expressionSource(raw.output),
    },
    exprs,
    targets: [...targets],
    agents,
  };
}

/** What a workflow will do, for a look before the first dispatch. */
export function plan({ graph, targets }: Program) {
  const perExecution =
    (1 + graph.limits.retries) * (1 + graph.limits.schemaRetries);
  let unknown = false;
  const walk = (steps: Record<string, Step>): [unknown[], number] => {
    let bound = 0;
    const list = Object.entries(steps).map(([id, step]) => {
      const kind = stepKind(step) as Kind;
      const when = expressionSource(step.when);
      if (kind === "agent") {
        const agent = step as AgentStep;
        const spread = expressionSource(agent.spread);
        const own = agent.schema ? perExecution : 1 + graph.limits.retries;
        bound += own * (spread ? graph.limits.maxSpread : 1);
        return {
          id,
          kind,
          agent: agent.agent,
          continue: agent.continue,
          spread,
          when,
          readOnly: agent.readOnly,
          schema: agent.schema !== undefined,
        };
      }
      if (kind === "loop") {
        const loop = step as LoopStep;
        const [inner, innerBound] = walk(loop.steps);
        bound += innerBound * loop.repeat.max;
        return {
          id,
          kind,
          when,
          max: loop.repeat.max,
          until: expressionSource(loop.repeat.until),
          state: loop.repeat.state !== undefined,
          steps: inner,
        };
      }
      if (kind === "workflow") unknown = true;
      return {
        id,
        kind,
        when,
        ...(kind === "workflow" ? { checked: "at run time" } : {}),
      };
    });
    return [list, bound];
  };
  const [steps, bound] = walk(graph.steps);
  const dispatchBound = unknown ? null : bound;
  return {
    ok: true,
    problems: [],
    warnings:
      dispatchBound !== null && dispatchBound > graph.limits.maxDispatches
        ? [
            `The worst case is ${dispatchBound} dispatches, above limits.maxDispatches (${graph.limits.maxDispatches}). The run fails if it gets there.`,
          ]
        : [],
    inputs: graph.inputs,
    targets,
    limits: graph.limits,
    dispatchBound,
    steps,
  };
}

// ---------------------------------------------------------------------------
// Evaluating expressions in a worker thread

type Evaluated = { empty: true } | { empty?: false; value: unknown };

class Evaluator {
  private worker: Worker | undefined;
  private next = 0;
  private closed = false;
  private failedStarts = 0;
  private readonly pending = new Map<
    number,
    {
      source: string;
      vars: Record<string, unknown>;
      max: number;
      resolve: (result: Evaluated) => void;
      reject: (error: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly define: [string, string][];

  constructor(define: [string, string][]) {
    this.define = define;
  }

  private start() {
    const file = import.meta.url.endsWith(".ts")
      ? "./workflow-worker.ts"
      : "./workflow-worker.js";
    const worker = new Worker(new URL(file, import.meta.url), {
      workerData: { define: this.define },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    worker.unref();
    worker.on("message", (message) => {
      if (this.worker !== worker) return;
      this.failedStarts = 0;
      const entry = this.pending.get(message.id);
      if (!entry) return;
      if (message.started) {
        clearTimeout(entry.timer);
        // The watchdog counts from the start of the evaluation, not from
        // the moment it was queued behind others.
        entry.timer = setTimeout(
          () => this.restart(message.id, "took longer than 1 s"),
          bounds.evalMs,
        );
        return;
      }
      clearTimeout(entry.timer);
      this.pending.delete(message.id);
      if (message.error !== undefined) entry.reject(new Error(message.error));
      else if (message.empty) entry.resolve({ empty: true });
      else entry.resolve({ value: JSON.parse(message.json) });
    });
    const died = () => {
      if (this.worker !== worker || this.closed) return;
      const running = [...this.pending].find(([, entry]) => entry.timer);
      // A worker that keeps dying before it answers will not recover.
      if (!running && ++this.failedStarts >= 3) {
        this.worker = undefined;
        for (const [id, entry] of this.pending) {
          this.pending.delete(id);
          entry.reject(new Error("The expression evaluator does not start."));
        }
        return;
      }
      this.restart(running?.[0], "exhausted the memory of the evaluator");
    };
    worker.on("error", died);
    worker.on("exit", died);
    this.worker = worker;
    return worker;
  }

  /** Fail the evaluation that overran and run the queued ones again. */
  private restart(culprit: number | undefined, reason: string) {
    const old = this.worker;
    this.worker = undefined;
    void old?.terminate();
    const entry = culprit === undefined ? undefined : this.pending.get(culprit);
    if (entry && culprit !== undefined) {
      clearTimeout(entry.timer);
      this.pending.delete(culprit);
      entry.reject(new Error(`The expression ${reason}.`));
    }
    if (!this.pending.size) return;
    const worker = this.start();
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.timer = undefined;
      worker.postMessage({
        id,
        source: waiting.source,
        vars: waiting.vars,
        max: waiting.max,
      });
    }
  }

  evaluate(
    source: string,
    vars: Record<string, unknown>,
    max: number = bounds.valueBytes,
  ): Promise<Evaluated> {
    return new Promise((resolve, reject) => {
      const id = this.next++;
      this.pending.set(id, { source, vars, max, resolve, reject });
      (this.worker ?? this.start()).postMessage({ id, source, vars, max });
    });
  }

  async close() {
    this.closed = true;
    await this.worker?.terminate();
  }
}

// ---------------------------------------------------------------------------
// Running

export type DispatchRequest = {
  target: string;
  prompt: string;
  /** Follow up in this Taube session instead of opening a conversation. */
  sessionId?: string;
  model?: string;
  effort?: string;
  requestId?: string;
  acceptEdits: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  path: string;
};
export type DispatchResult = {
  ok: boolean;
  text: string;
  sessionId: string | null;
  conversationId?: string | null;
  model?: string;
  error?: string;
  /** The prompt never reached the agent; a second attempt is safe. */
  transient?: boolean;
};
export type Dispatch = (request: DispatchRequest) => Promise<DispatchResult>;

export type StepRecord = {
  path: string;
  status: "running" | "completed" | "failed" | "skipped";
  dispatches?: number;
  retries?: number;
  schemaRetries?: number;
  ms?: number;
  error?: string;
  steps?: StepRecord[];
};

export type RunResult = {
  runId: string | null;
  status: "completed" | "failed" | "interrupted";
  output?: unknown;
  error: string | null;
  problems: Problem[];
  totals: {
    dispatches: number;
    retries: number;
    schemaRetries: number;
    ms: number;
  };
  steps: StepRecord[];
  journal?: string;
};

/** Ends the whole run, not only the step it happens in. */
class RunStop extends Error {
  readonly limit?: string;
  constructor(message: string, limit?: string) {
    super(message);
    this.limit = limit;
  }
}

export type RunOptions = {
  dispatch: Dispatch;
  runId?: string;
  acceptEdits?: boolean;
  /** Run without dispatches; values per step ID replace the default stub. */
  stub?: Record<string, unknown> | true;
  event?: (event: Record<string, unknown>) => void;
  log?: (message: string) => void;
  signal?: AbortSignal;
  knownTarget?: CheckOptions["knownTarget"];
};

type Run = {
  options: RunOptions;
  limits: Limits;
  evaluator: Evaluator;
  abort: AbortController;
  stop?: RunStop;
  totals: RunResult["totals"];
  executions: number;
  requests: number;
  root: Program;
  event(type: string, fields: Record<string, unknown>): void;
  log(message: string): void;
};

type Frame = {
  program: Program;
  vars: Record<string, unknown>;
  skipped: Set<string>;
  /** Per step: the Taube session of the conversation it last used. */
  conversations: Map<string, { sessionId: string; target: string }>;
  loopDepth: number;
  subDepth: number;
  readOnly: boolean;
};

function bytes(value: unknown) {
  return Buffer.byteLength(
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

function halt(run: Run, stop: RunStop): never {
  run.stop ??= stop;
  run.abort.abort();
  throw run.stop;
}

async function evaluate(
  run: Run,
  frame: Frame,
  source: string,
  extra: Record<string, unknown> = {},
  max?: number,
): Promise<Evaluated & { skipped: string[] }> {
  if (run.abort.signal.aborted) throw run.stop ?? new RunStop("interrupted");
  const expr = frame.program.exprs.get(source) ?? parseExpr(source);
  const vars: Record<string, unknown> = {};
  for (const name of expr.refs) {
    if (Object.hasOwn(extra, name)) vars[name] = extra[name];
    else if (Object.hasOwn(frame.vars, name)) vars[name] = frame.vars[name];
  }
  const result = await run.evaluator.evaluate(source, vars, max);
  return {
    ...result,
    skipped: expr.refs.filter((name) => frame.skipped.has(name)),
  };
}

/** Evaluate where a value leaves an expression: empty is an error. */
async function value(
  run: Run,
  frame: Frame,
  source: string,
  what: string,
  extra?: Record<string, unknown>,
) {
  const result = await evaluate(run, frame, source, extra);
  if (!result.empty) return result.value;
  throw new Error(
    `${what} is empty.${
      result.skipped.length
        ? ` It reads ${result.skipped.map((name) => `$${name}`).join(", ")}, which was skipped.`
        : " A filter that matches nothing and a missing field are empty; wrap a list in [ ... ]."
    }`,
  );
}

async function condition(run: Run, frame: Frame, source: string) {
  const result = await evaluate(run, frame, source);
  return !result.empty && truthy(result.value);
}

async function render(
  run: Run,
  frame: Frame,
  template: string,
  extra?: Record<string, unknown>,
) {
  let prompt = "";
  for (const part of templateParts(template)) {
    if (typeof part === "string") prompt += part;
    else {
      const result = await value(
        run,
        frame,
        part.source,
        `\${${part.source}}`,
        extra,
      );
      prompt += typeof result === "string" ? result : JSON.stringify(result);
    }
  }
  if (!prompt.trim()) throw new Error("The prompt is empty.");
  if (bytes(prompt) > bounds.promptBytes)
    throw new Error(
      `The prompt has ${bytes(prompt)} bytes; the bound is ${bounds.promptBytes}.`,
    );
  return prompt;
}

/** Run one agent step, or one element of a spread. Returns its value. */
async function callAgent(
  run: Run,
  frame: Frame,
  id: string,
  step: AgentStep,
  record: StepRecord,
  extra?: Record<string, unknown>,
): Promise<unknown> {
  const brief = await render(run, frame, step.prompt, extra);
  const follows = step.continue;
  const conversation =
    follows === undefined ? undefined : frame.conversations.get(follows);
  if (follows !== undefined && follows !== id && !conversation)
    throw new Error(
      `continue: step ${follows} has no conversation yet. It was skipped or has not run.`,
    );
  const target = conversation?.target ?? (step.agent as string);
  const acceptEdits =
    run.options.acceptEdits === true && !step.readOnly && !frame.readOnly;
  record.dispatches = 0;
  record.retries = 0;
  record.schemaRetries = 0;

  const { stub } = run.options;
  const send = async (prompt: string, sessionId: string | undefined) => {
    for (let attempt = 1; ; attempt++) {
      if (run.abort.signal.aborted)
        throw run.stop ?? new RunStop("interrupted");
      if (run.totals.dispatches >= run.limits.maxDispatches)
        halt(
          run,
          new RunStop(
            `limit_reached: maxDispatches (${run.limits.maxDispatches})`,
            "maxDispatches",
          ),
        );
      run.totals.dispatches += 1;
      record.dispatches = (record.dispatches ?? 0) + 1;
      // Every attempt takes a new ID: Taube registers it before the adapter
      // starts.
      const requestId =
        sessionId === undefined
          ? `d${String(++run.requests).padStart(4, "0")}`
          : undefined;
      run.event("dispatch_started", {
        path: record.path,
        attempt,
        requestId,
        continues: sessionId,
        prompt,
      });
      const started = Date.now();
      const reply: DispatchResult = stub
        ? {
            ok: true,
            sessionId: sessionId ?? `stub-${run.totals.dispatches}`,
            text:
              stub !== true && Object.hasOwn(stub, id)
                ? typeof stub[id] === "string"
                  ? (stub[id] as string)
                  : JSON.stringify(stub[id])
                : step.schema
                  ? JSON.stringify(stubValue(step.schema))
                  : "stub",
          }
        : await run.options.dispatch({
            target,
            prompt,
            sessionId,
            model: step.model,
            effort: step.effort,
            requestId,
            acceptEdits,
            timeoutMs: (step.timeout ?? run.limits.stepTimeout) * 1000,
            signal: run.abort.signal,
            path: record.path,
          });
      run.event("dispatch_finished", {
        path: record.path,
        attempt,
        sessionId: reply.sessionId,
        conversationId: reply.conversationId,
        status: reply.ok ? "completed" : "failed",
        transient: reply.transient,
        error: reply.error,
        reply: reply.text,
        reportedModel: reply.model,
        ms: Date.now() - started,
      });
      if (run.abort.signal.aborted)
        throw run.stop ?? new RunStop("interrupted");
      if (reply.ok || !reply.transient || attempt > run.limits.retries)
        return reply;
      run.totals.retries += 1;
      record.retries = (record.retries ?? 0) + 1;
      run.log(`${record.path} retry ${attempt}: ${reply.error}`);
    }
  };

  let reply = await send(
    brief + (step.schema ? schemaBrief(step.schema) : ""),
    conversation?.sessionId,
  );
  let result: unknown;
  for (;;) {
    if (!reply.ok) throw new Error(reply.error ?? "The dispatch failed.");
    if (bytes(reply.text) > bounds.valueBytes)
      throw new Error(
        `The reply has ${bytes(reply.text)} bytes; the bound is ${bounds.valueBytes}.`,
      );
    if (reply.sessionId) {
      const entry = { sessionId: reply.sessionId, target };
      frame.conversations.set(id, entry);
      // The conversation is shared by every step that continues it.
      if (follows !== undefined) frame.conversations.set(follows, entry);
    }
    if (!step.schema) {
      result = reply.text;
      break;
    }
    const candidates = jsonCandidates(reply.text);
    const schema = step.schema;
    // Only the last top-level value counts; an earlier one may be an example.
    const match =
      candidates.length && !schemaErrors(candidates.at(-1), schema).length
        ? candidates.at(-1)
        : undefined;
    if (match !== undefined) {
      result = match;
      break;
    }
    const faults = candidates.length
      ? schemaErrors(candidates.at(-1), schema)
      : ["No JSON object or array found in the reply"];
    const complaint = `The reply does not match the output schema: ${faults.join("; ")}`;
    if ((record.schemaRetries ?? 0) >= run.limits.schemaRetries)
      throw new Error(complaint);
    if (!reply.sessionId)
      throw new Error(
        `${complaint}. The dispatch has no session to correct in.`,
      );
    run.totals.schemaRetries += 1;
    record.schemaRetries = (record.schemaRetries ?? 0) + 1;
    run.event("schema_retry", { path: record.path, faults });
    run.log(`${record.path} schema correction ${record.schemaRetries}`);
    reply = await send(
      `${complaint}.\nSend the corrected JSON value only.`,
      reply.sessionId,
    );
  }
  return result;
}

async function runSteps(
  run: Run,
  frame: Frame,
  steps: Record<string, Step>,
  prefix: string,
  records: StepRecord[],
) {
  for (const [id, step] of Object.entries(steps)) {
    const path = `${prefix}${id}`;
    const record: StepRecord = { path, status: "running" };
    records.push(record);
    const started = Date.now();
    if (++run.executions > bounds.executions)
      halt(
        run,
        new RunStop(
          `limit_reached: step executions (${bounds.executions})`,
          "executions",
        ),
      );
    run.event("step_started", { path });
    run.log(`${path} started`);
    const finish = (status: StepRecord["status"], result?: unknown) => {
      record.status = status;
      record.ms = Date.now() - started;
      run.event("step_finished", {
        path,
        status,
        value: result,
        error: record.error,
        ms: record.ms,
      });
      run.log(
        `${path} ${status}${status === "failed" ? `: ${record.error}` : ""} (${(record.ms / 1000).toFixed(1)} s)`,
      );
    };
    try {
      delete frame.vars[id];
      frame.skipped.delete(id);
      const when = expressionSource(step.when);
      if (when && !(await condition(run, frame, when))) {
        frame.skipped.add(id);
        finish("skipped");
        continue;
      }
      const kind = stepKind(step);
      let result: unknown;
      if (kind === "transform") {
        result = await value(
          run,
          frame,
          expressionSource((step as TransformStep).transform) as string,
          "The result of the transform",
        );
      } else if (kind === "agent") {
        const agent = step as AgentStep;
        const spread = expressionSource(agent.spread);
        if (!spread) result = await callAgent(run, frame, id, agent, record);
        else result = await runSpread(run, frame, id, agent, spread, record);
      } else if (kind === "loop") {
        result = await runLoop(run, frame, step as LoopStep, path, record);
      } else {
        result = await runSub(run, frame, step as SubStep, path, record);
      }
      const limit =
        kind === "agent" && (step as AgentStep).spread !== undefined
          ? bounds.spreadBytes
          : bounds.valueBytes;
      if (bytes(result) > limit) {
        const message = `The value has ${bytes(result)} bytes; the bound is ${limit}.`;
        if (limit === bounds.spreadBytes)
          halt(
            run,
            new RunStop(
              `limit_reached: spread value. ${message}`,
              "spreadValue",
            ),
          );
        throw new Error(message);
      }
      frame.vars[id] = result;
      finish("completed", result);
    } catch (error) {
      record.error = (error as Error).message;
      finish("failed");
      if (error instanceof RunStop || error instanceof StepFailure) throw error;
      throw new StepFailure(`${path}: ${record.error}`);
    }
  }
}

class StepFailure extends Error {}

async function runSpread(
  run: Run,
  frame: Frame,
  id: string,
  step: AgentStep,
  spread: string,
  record: StepRecord,
) {
  const evaluated = await evaluate(run, frame, spread, {}, bounds.spreadBytes);
  if (evaluated.empty && evaluated.skipped.length)
    throw new Error(
      `spread is empty and reads ${evaluated.skipped.map((name) => `$${name}`).join(", ")}, which was skipped.`,
    );
  // A single value is a list of one; nothing is an empty list.
  const items: unknown[] = evaluated.empty
    ? []
    : Array.isArray(evaluated.value)
      ? evaluated.value
      : [evaluated.value];
  if (items.length > run.limits.maxSpread)
    halt(
      run,
      new RunStop(
        `limit_reached: maxSpread (${run.limits.maxSpread}); the spread has ${items.length} elements`,
        "maxSpread",
      ),
    );
  const ok: { index: number; item: unknown; value: unknown }[] = [];
  const errors: { index: number; item: unknown; error: string }[] = [];
  const elements: StepRecord[] = items.map((_, index) => ({
    path: `${record.path}[${index}]`,
    status: "running",
  }));
  record.steps = elements;
  let next = 0;
  const worker = async () => {
    while (next < items.length && !run.abort.signal.aborted) {
      const index = next++;
      const element = elements[index];
      const started = Date.now();
      run.executions += 1;
      run.event("step_started", { path: element.path });
      let result: unknown;
      try {
        result = await callAgent(run, frame, id, step, element, {
          item: items[index],
          index,
        });
        if (bytes(result) > bounds.valueBytes)
          throw new Error(
            `The value has ${bytes(result)} bytes; the bound is ${bounds.valueBytes}.`,
          );
        element.status = "completed";
        ok.push({ index, item: items[index], value: result });
      } catch (error) {
        element.status = "failed";
        element.error = (error as Error).message;
        // A limit ends the run; it is never one error among others.
        if (!(error instanceof RunStop))
          errors.push({ index, item: items[index], error: element.error });
      }
      element.ms = Date.now() - started;
      run.event("step_finished", {
        path: element.path,
        status: element.status,
        value: result,
        error: element.error,
        ms: element.ms,
      });
      run.log(
        `${element.path} ${element.status}${element.error ? `: ${element.error}` : ""} (${(element.ms / 1000).toFixed(1)} s)`,
      );
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(run.limits.concurrency, items.length) },
      worker,
    ),
  );
  for (const element of elements) {
    record.dispatches = (record.dispatches ?? 0) + (element.dispatches ?? 0);
    record.retries = (record.retries ?? 0) + (element.retries ?? 0);
    record.schemaRetries =
      (record.schemaRetries ?? 0) + (element.schemaRetries ?? 0);
    if (element.status === "running") element.status = "skipped";
  }
  if (run.stop) throw run.stop;
  if (run.abort.signal.aborted) throw new RunStop("interrupted");
  ok.sort((a, b) => a.index - b.index);
  errors.sort((a, b) => a.index - b.index);
  const needed = step.minOk ?? items.length;
  if (!items.length && needed > 0)
    throw new Error(
      `spread is an empty list, and minOk is ${needed}. Guard the step with when.`,
    );
  if (ok.length < needed)
    throw new Error(
      `${errors.length} of ${items.length} elements failed, and ${needed} must succeed. First error, element ${errors[0]?.index}: ${errors[0]?.error}`,
    );
  return { ok, errors };
}

async function runLoop(
  run: Run,
  frame: Frame,
  step: LoopStep,
  path: string,
  record: StepRecord,
) {
  const { max, state } = step.repeat;
  const until = expressionSource(step.repeat.until);
  const next = expressionSource(state?.next);
  const inner = Object.keys(step.steps);
  // A nested loop has its own round and state; restore the outer ones after.
  const saved = Object.fromEntries(
    ["round", "state"]
      .filter((name) => Object.hasOwn(frame.vars, name))
      .map((name) => [name, frame.vars[name]]),
  );
  record.steps = [];
  let current: unknown;
  if (state)
    current = await value(
      run,
      frame,
      expressionSource(state.init) as string,
      "state.init",
    );
  const keys = isObject(current) ? Object.keys(current) : undefined;
  let count = 0;
  let done = false;
  frame.loopDepth += 1;
  try {
    while (!done && count < max) {
      count += 1;
      frame.vars.round = count;
      if (state) frame.vars.state = current;
      for (const name of inner) {
        delete frame.vars[name];
        frame.skipped.delete(name);
      }
      const round: StepRecord = {
        path: `${path}#${count}`,
        status: "running",
        steps: [],
      };
      record.steps.push(round);
      try {
        await runSteps(
          run,
          frame,
          step.steps,
          `${path}#${count}.`,
          round.steps as StepRecord[],
        );
        round.status = "completed";
      } catch (error) {
        round.status = "failed";
        throw error;
      }
      // The round's own round and state again, after a nested loop.
      frame.vars.round = count;
      if (state) frame.vars.state = current;
      if (next) {
        const produced = await value(run, frame, next, "state.next");
        if (keys) {
          const missing = isObject(produced)
            ? keys.filter((key) => !Object.hasOwn(produced, key))
            : keys;
          if (missing.length)
            throw new Error(
              `state.next dropped ${missing.join(", ")}. An object constructor drops a key whose value is empty; wrap lists in [ ... ].`,
            );
        }
        current = produced;
        frame.vars.state = current;
        run.event("state_changed", { path, round: count, state: current });
      }
      if (until) done = await condition(run, frame, until);
    }
    const last = Object.fromEntries(
      inner
        .filter((name) => Object.hasOwn(frame.vars, name))
        .map((name) => [name, frame.vars[name]]),
    );
    return { count, done, last, ...(state ? { state: current } : {}) };
  } finally {
    frame.loopDepth -= 1;
    for (const name of ["round", "state", ...inner]) {
      delete frame.vars[name];
      frame.skipped.delete(name);
    }
    Object.assign(frame.vars, saved);
  }
}

async function runSub(
  run: Run,
  frame: Frame,
  step: SubStep,
  path: string,
  record: StepRecord,
) {
  if (frame.subDepth >= bounds.subDepth)
    halt(
      run,
      new RunStop(
        `limit_reached: sub-workflows nest at most ${bounds.subDepth} levels`,
        "subDepth",
      ),
    );
  const source = expressionSource(step.workflow) as string;
  const produced = await value(run, frame, source, "The workflow expression");
  let program: Program;
  try {
    program = await loadGraph(produced, {
      outer: {
        names: [...Object.keys(frame.vars), ...frame.skipped],
        targets: run.root.targets,
        defines: run.root.graph.define.map(([name]) => name),
        loopDepth: frame.loopDepth,
        limits: run.limits,
      },
    });
  } catch (error) {
    throw new Error(
      `The sub-workflow is not valid.\n${(error as Error).message}`,
    );
  }
  // A sub-workflow is text that an agent produced, so it cannot edit unless
  // the author of the workflow step says so.
  const readOnly = frame.readOnly || step.readOnly !== false;
  const child: Frame = {
    program,
    vars: { ...frame.vars },
    skipped: new Set(frame.skipped),
    conversations: new Map(),
    loopDepth: frame.loopDepth,
    subDepth: frame.subDepth + 1,
    readOnly,
  };
  record.steps = [];
  await runSteps(run, child, program.graph.steps, `${path}/`, record.steps);
  if (program.graph.output)
    return value(run, child, program.graph.output, "output");
  return Object.fromEntries(
    Object.keys(program.graph.steps)
      .filter((name) => Object.hasOwn(child.vars, name))
      .map((name) => [name, child.vars[name]]),
  );
}

export async function runWorkflow(
  program: Program,
  inputs: Record<string, unknown>,
  options: RunOptions,
): Promise<RunResult> {
  const started = Date.now();
  const result: RunResult = {
    runId: options.runId ?? `wf-${randomUUID()}`,
    status: "failed",
    output: null,
    error: null,
    problems: [],
    totals: { dispatches: 0, retries: 0, schemaRetries: 0, ms: 0 },
    steps: [],
  };
  const run: Run = {
    options,
    limits: program.graph.limits,
    evaluator: new Evaluator(program.graph.define),
    abort: new AbortController(),
    totals: result.totals,
    executions: 0,
    requests: 0,
    root: program,
    event: (type, fields) =>
      options.event?.({ type, at: new Date().toISOString(), ...fields }),
    log: options.log ?? (() => {}),
  };
  const interrupt = () => {
    run.stop ??= new RunStop("interrupted");
    run.abort.abort();
  };
  if (options.signal?.aborted) interrupt();
  options.signal?.addEventListener("abort", interrupt);
  const timer = setTimeout(() => {
    run.stop ??= new RunStop(
      `limit_reached: runTimeout (${run.limits.runTimeout} s)`,
      "runTimeout",
    );
    run.abort.abort();
  }, run.limits.runTimeout * 1000);
  const frame: Frame = {
    program,
    vars: { inputs },
    skipped: new Set(),
    conversations: new Map(),
    loopDepth: 0,
    subDepth: 0,
    readOnly: false,
  };
  run.event("run_started", {
    runId: result.runId,
    stub: options.stub !== undefined,
  });
  try {
    await runSteps(run, frame, program.graph.steps, "", result.steps);
    if (program.graph.output)
      result.output = await value(run, frame, program.graph.output, "output");
    else {
      const { inputs: _inputs, ...values } = frame.vars;
      result.output = values;
    }
    result.status = "completed";
  } catch (error) {
    const stop = run.stop;
    if (stop && !stop.limit) {
      result.status = "interrupted";
      result.error = "interrupted";
    } else result.error = stop?.message ?? (error as Error).message;
    if (stop?.limit) run.event("limit_reached", { limit: stop.limit });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", interrupt);
    await run.evaluator.close();
  }
  result.totals.ms = Date.now() - started;
  run.event("run_finished", {
    status: result.status,
    error: result.error,
    totals: result.totals,
  });
  return result;
}

// ---------------------------------------------------------------------------
// CLI

export function readInputs(graph: Graph, pairs: string[]) {
  const inputs: Record<string, unknown> = {};
  const given = new Set<string>();
  for (const pair of pairs) {
    const split = pair.indexOf("=");
    const name = split < 1 ? pair : pair.slice(0, split);
    if (split < 1) throw new Error(`--input ${pair}: write NAME=VALUE.`);
    if (!Object.hasOwn(graph.inputs, name))
      throw new Error(
        `--input ${name} is not a declared input. Declared: ${Object.keys(graph.inputs).join(", ") || "none"}.`,
      );
    if (given.has(name)) throw new Error(`--input ${name} is given twice.`);
    given.add(name);
    const { type } = graph.inputs[name];
    const raw = pair.slice(split + 1);
    if (type === "string") inputs[name] = raw;
    else {
      let parsed: unknown;
      try {
        parsed = parseStrict(raw);
      } catch (error) {
        throw new Error(
          `--input ${name} needs ${type === "json" ? "valid JSON" : `a ${type}`}: ${(error as Error).message}`,
        );
      }
      if (type !== "json" && typeof parsed !== type)
        throw new Error(`--input ${name} needs a ${type}.`);
      inputs[name] = parsed;
    }
  }
  const missing: string[] = [];
  for (const [name, spec] of Object.entries(graph.inputs)) {
    if (given.has(name)) continue;
    if ("default" in spec) inputs[name] = spec.default;
    else missing.push(name);
  }
  if (missing.length)
    throw new Error(`Missing --input for ${missing.join(", ")}.`);
  return inputs;
}

const permanent =
  /sign in|authenticat|not advertise|non-empty instruction|caller|permission|unknown target|invalid target/i;

/** Run every agent step as a child `taube dispatch` under one dispatcher. */
function cliDispatch(
  runId: string,
  shared: string[],
  cwd: string,
  depth: number,
  children: Set<ReturnType<typeof spawn>>,
): Dispatch {
  return async (request) => {
    const args =
      request.sessionId === undefined
        ? [
            request.target,
            "--request-id",
            request.requestId as string,
            "--cwd",
            cwd,
          ]
        : ["--session", request.sessionId];
    if (request.sessionId === undefined) {
      if (request.model) args.push("--model", request.model);
      if (request.effort) args.push("--effort", request.effort);
      // Taube cannot switch accept-edits on a follow-up yet.
      if (request.acceptEdits) args.push("--accept-edits");
    }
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
        "--permission-mode",
        "deny",
        ...shared,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...taubeChildEnv(), TAUBE_WORKFLOW_DEPTH: String(depth) },
      },
    );
    children.add(child);
    let timedOut = false;
    const stop = () => child.kill("SIGINT");
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, request.timeoutMs);
    request.signal.addEventListener("abort", stop);
    if (request.signal.aborted) stop();
    child.stdin.on("error", () => {});
    child.stdin.end(request.prompt);
    const [stdout, stderr, code] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      new Promise<number | null>((done) => {
        child.on("error", () => done(null));
        child.on("close", done);
      }),
    ]);
    clearTimeout(timer);
    request.signal.removeEventListener("abort", stop);
    children.delete(child);
    let result: Record<string, unknown> = {};
    let reported = false;
    try {
      result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
      reported = isObject(result);
    } catch {}
    const ok = code === 0 && result.status === "completed";
    const error = timedOut
      ? `The dispatch exceeded its timeout of ${request.timeoutMs / 1000} s.`
      : String(
          result.error ??
            (stderr.trim().split("\n").at(-1) || `dispatch exited ${code}`),
        );
    return {
      ok,
      text: String(result.finalResponse ?? result.text ?? ""),
      sessionId: typeof result.sessionId === "string" ? result.sessionId : null,
      conversationId:
        typeof result.acpSessionId === "string" ? result.acpSessionId : null,
      model:
        typeof result.reportedModel === "string"
          ? result.reportedModel
          : undefined,
      error: ok ? undefined : error,
      // Until Taube reports failure codes and delivery, only a dispatch whose
      // adapter never opened a session counts as not delivered.
      // A dispatch that died without a result may have delivered the prompt.
      transient:
        !ok &&
        reported &&
        !timedOut &&
        !request.signal.aborted &&
        request.sessionId === undefined &&
        result.acpSessionId == null &&
        result.failure === undefined &&
        result.errorCode === undefined &&
        !permanent.test(error),
    };
  };
}

function runsDirectory() {
  return join(taubeHome(), "workflows");
}

async function readSource(name: string, cwd: string) {
  if (name === "-") return text(process.stdin);
  if (name.startsWith("plugin:"))
    throw new Error("Plugin workflows are not part of this prototype.");
  if (idPattern.test(name)) {
    const file = join(cwd, ".taube", "workflows", `${name}.json`);
    if (existsSync(file)) return readFile(file, "utf8");
    if (!existsSync(name))
      throw new Error(
        `No workflow named ${name}: ${file} does not exist. Pass a path with / or .json for a file.`,
      );
  }
  return readFile(name, "utf8");
}

async function knownTarget(name: string, cwd: string) {
  const { findTarget } = await import("./targets.ts");
  const { readAgentConfig } = await import("./adapter.ts");
  try {
    // Installed means: a command configured for the working directory or the
    // user, an adapter on PATH or a private install. A registry entry that
    // npx would fetch does not count.
    const local = await readAgentConfig(join(cwd, ".acpxrc.json"));
    if (local && Object.hasOwn(local, name)) return true;
    const target = await findTarget(name, { forListing: true });
    return Boolean(target?.argv || target?.detected || target?.installation);
  } catch {
    return false;
  }
}

function processAlive(pid: unknown) {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readRun(id: string) {
  if (!/^wf-[\w-]+$/.test(id)) throw new Error(`Not a run ID: ${id}.`);
  const directory = join(runsDirectory(), id);
  let run: Record<string, unknown>;
  try {
    run = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
  } catch {
    throw new Error(`No workflow run ${id}.`);
  }
  // A run whose engine died without a word was interrupted.
  if (run.status === "running" && !processAlive(run.pid))
    run.status = "interrupted";
  return { directory, run };
}

/** The events of a run, oldest first; with `tail` only the last ones. */
async function journal(id: string, tail: string | undefined) {
  const { directory, run } = await readRun(id);
  const count = tail === undefined ? undefined : Number(tail);
  if (count !== undefined && (!Number.isInteger(count) || count < 1))
    throw new Error("--tail needs a whole number from 1.");
  const lines = (await readFile(join(directory, "events.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean);
  const events = (count === undefined ? lines : lines.slice(-count)).map(
    (line) => {
      try {
        return JSON.parse(line);
      } catch {
        // The engine was killed in the middle of a line.
        return { type: "unreadable" };
      }
    },
  );
  return { runId: id, status: run.status, total: lines.length, events };
}

async function status(id: string | undefined, values: boolean) {
  if (id === undefined) {
    let names: string[] = [];
    try {
      names = await readdir(runsDirectory());
    } catch {}
    const runs = [];
    for (const name of names.filter((entry) => entry.startsWith("wf-"))) {
      try {
        const { run } = await readRun(name);
        runs.push({
          runId: name,
          status: run.status,
          startedAt: run.startedAt,
          stub: run.stub,
        });
      } catch {}
    }
    runs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return { runs };
  }
  const { directory, run } = await readRun(id);
  const { workflow: _workflow, ...summary } = run;
  if (!values) return { ...summary, journal: directory };
  const found: Record<string, unknown> = {};
  let state: Record<string, unknown> = {};
  try {
    for (const line of (
      await readFile(join(directory, "events.jsonl"), "utf8")
    ).split("\n")) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.type === "step_finished" && event.status === "completed")
        found[event.path] = event.value;
      if (event.type === "state_changed")
        state = { ...state, [`${event.path}#${event.round}`]: event.state };
    }
  } catch {}
  return { ...summary, journal: directory, values: found, state };
}

async function stopRun(id: string, shared: string[]) {
  const { run } = await readRun(id);
  if (run.status !== "running" && run.status !== "interrupted")
    return { runId: id, status: run.status, stopping: false };
  if (processAlive(run.pid)) {
    // The live engine stops its dispatches and records the interruption.
    process.kill(run.pid as number, "SIGINT");
    return { runId: id, status: "running", stopping: true };
  }
  const cli = (args: string[]) =>
    new Promise<string>((done) => {
      const child = spawn(
        process.execPath,
        [...process.execArgv, process.argv[1], ...args, ...shared],
        { stdio: ["ignore", "pipe", "ignore"], env: taubeChildEnv() },
      );
      void text(child.stdout).then(done);
    });
  let sessions: { id: string }[] = [];
  try {
    sessions = JSON.parse(
      await cli(["sessions", "--dispatcher", id, "--status", "running"]),
    ).sessions;
  } catch {}
  for (const session of sessions)
    await cli(["sessions", "stop", session.id, "--dispatcher", id]);
  return {
    runId: id,
    status: "interrupted",
    stopping: true,
    stoppedSessions: sessions.map((session) => session.id),
  };
}

const usage =
  "Usage: taube workflow validate (FILE | NAME | -) [--input NAME=VALUE ...] [--cwd DIR]\n" +
  "       taube workflow run (FILE | NAME | -) [--input NAME=VALUE ...] [--cwd DIR] [--accept-edits] [--stub [FILE]]\n" +
  "       taube workflow status [RUN] [--values]\n" +
  "       taube workflow stop RUN\n" +
  "       taube workflow journal RUN [--tail N]\n" +
  "       taube workflow continue RUN";

export async function workflowCommand(args: string[], help: string) {
  const print = (document: unknown) =>
    new Promise<void>((done) => {
      process.stdout.write(`${JSON.stringify(document, null, 2)}\n`, () =>
        done(),
      );
    });
  const invalid = async (error: string, problems: Problem[] = []) => {
    await print({
      runId: null,
      ok: false,
      status: "failed",
      error,
      problems,
    });
    return 2;
  };
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    return invalid(`${(error as Error).message}\n${usage}`);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(help);
    return 0;
  }
  const [command, name] = positionals;
  const shared: string[] = [];
  for (const flag of ["caller-harness", "caller-session-id"] as const) {
    for (const item of values[flag] ?? []) shared.push(`--${flag}`, item);
  }
  try {
    if (command === "status" && positionals.length <= 2) {
      await print(await status(name, values.values === true));
      return 0;
    }
    if (command === "stop" && positionals.length === 2) {
      await print(await stopRun(name, shared));
      return 0;
    }
    if (command === "journal" && positionals.length === 2) {
      await print(await journal(name, values.tail));
      return 0;
    }
    if (command === "continue" && positionals.length === 2)
      return invalid(
        "workflow continue is not part of this prototype. Read the failed steps with workflow status RUN --values and start a new run.",
      );
    if (command === "plan")
      return invalid("workflow plan is now workflow validate.");
  } catch (error) {
    return invalid((error as Error).message);
  }
  if ((command !== "run" && command !== "validate") || positionals.length !== 2)
    return invalid(usage);
  if (values["permission-mode"]?.some((mode) => mode !== "deny"))
    return invalid(
      "--permission-mode caller needs a detached run, which this version does not have. Use --accept-edits for steps that change files; a step that still asks for permission fails.",
    );
  const cwd = resolve(values.cwd ?? ".");
  let source: string;
  let program: Program;
  let inputs: Record<string, unknown>;
  let stub: RunOptions["stub"];
  try {
    source = await readSource(name, cwd);
  } catch (error) {
    return invalid((error as Error).message);
  }
  let raw: unknown;
  try {
    raw = parseStrict(source);
  } catch (error) {
    return invalid(
      `The workflow is not valid JSON: ${(error as Error).message}`,
    );
  }
  try {
    program = await loadGraph(raw, {
      knownTarget: (target) => knownTarget(target, cwd),
    });
  } catch (error) {
    if (error instanceof WorkflowError)
      return invalid("The workflow has problems.", error.problems);
    return invalid((error as Error).message);
  }
  try {
    // validate checks the inputs it is given; run needs all of them.
    inputs =
      command === "validate" && !values.input?.length
        ? {}
        : readInputs(program.graph, values.input ?? []);
    if (values.stub !== undefined) {
      stub = true;
      if (values.stub) {
        const file = parseStrict(await readFile(values.stub, "utf8"));
        if (!isObject(file))
          throw new Error("The stub file is an object of STEP_ID: value.");
        stub = file;
      }
    }
  } catch (error) {
    return invalid((error as Error).message);
  }
  if (command === "validate") {
    await print(plan(program));
    return 0;
  }
  const depth = Number(process.env.TAUBE_WORKFLOW_DEPTH ?? 0);
  if (depth >= 2)
    return invalid(
      "A workflow that was started from inside a workflow step cannot start another workflow.",
    );

  const runId = `wf-${randomUUID()}`;
  const directory = join(runsDirectory(), runId);
  const runFile = join(directory, "run.json");
  const header = {
    runId,
    status: "running" as string,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    stub: stub !== undefined,
    cwd,
    acceptEdits: values["accept-edits"] === true,
    inputs,
    workflow: raw,
  };
  const save = async (document: unknown) => {
    await writeFile(`${runFile}.tmp`, JSON.stringify(document, null, 2), {
      mode: 0o600,
    });
    await rename(`${runFile}.tmp`, runFile);
  };
  let events: ReturnType<typeof createWriteStream>;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(runsDirectory(), 0o700);
    await save(header);
    events = createWriteStream(join(directory, "events.jsonl"), {
      mode: 0o600,
    });
    await new Promise<void>((done, fail) => {
      events.once("open", () => done());
      events.once("error", fail);
    });
  } catch (error) {
    return invalid(`Cannot write the journal: ${(error as Error).message}`);
  }
  let written = 0;
  const abort = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const onSignal = () => abort.abort();
  for (const signal of signals) process.on(signal, onSignal);
  const children = new Set<ReturnType<typeof spawn>>();
  const running = new Map<string, number>();
  const heartbeat = setInterval(() => {
    for (const [path, since] of running)
      console.error(
        `taube: workflow ${path} still running (${Math.round((Date.now() - since) / 1000)} s)`,
      );
  }, 30_000);
  const result = await runWorkflow(program, inputs, {
    runId,
    stub,
    acceptEdits: header.acceptEdits,
    signal: abort.signal,
    dispatch: cliDispatch(runId, shared, cwd, depth + 1, children),
    log: (message) => console.error(`taube: workflow ${message}`),
    event: (event) => {
      if (event.type === "dispatch_started")
        running.set(String(event.path), Date.now());
      if (event.type === "dispatch_finished")
        running.delete(String(event.path));
      const line = `${JSON.stringify(event)}\n`;
      written += Buffer.byteLength(line);
      if (written > bounds.journalBytes) abort.abort();
      else events.write(line);
    },
  });
  clearInterval(heartbeat);
  for (const signal of signals) process.off(signal, onSignal);
  if (written > bounds.journalBytes) {
    result.status = "failed";
    result.error = `limit_reached: journal (${bounds.journalBytes} bytes)`;
  }
  // The result is printed only after every child has exited and the journal
  // is closed.
  await Promise.all(
    [...children].map(
      (child) => new Promise((done) => child.once("close", done)),
    ),
  );
  await new Promise<void>((done) => events.end(() => done()));
  result.journal = directory;
  await save({
    ...header,
    status: result.status,
    finishedAt: new Date().toISOString(),
    error: result.error,
    totals: result.totals,
    output: result.output,
    steps: result.steps,
  });
  await print(result);
  return result.status === "completed"
    ? 0
    : result.status === "interrupted"
      ? 130
      : 1;
}

function parse(args: string[]) {
  // --stub takes an optional file: normalise a bare --stub first.
  const normal = args.flatMap((arg, index) =>
    arg === "--stub" &&
    (args[index + 1] === undefined || args[index + 1].startsWith("--"))
      ? ["--stub="]
      : [arg],
  );
  return parseArgs({
    args: normal,
    allowPositionals: true,
    options: {
      ...callerOptions,
      ...permissionModeOptions,
      input: { type: "string", multiple: true },
      cwd: { type: "string" },
      stub: { type: "string" },
      "accept-edits": { type: "boolean" },
      values: { type: "boolean" },
      tail: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}
