import jsonata from "jsonata";
import { isRecord } from "./shared/record.ts";

export const removed = new Set(["eval", "now", "millis", "random", "shuffle"]);
export const functions = new Set(
  "sum count max min average string substring substringBefore substringAfter lowercase uppercase length trim pad match contains replace split join formatNumber formatBase formatInteger parseInteger number floor ceil round abs sqrt power boolean not map zip filter single reduce sift keys lookup append exists spread merge reverse each error assert type sort distinct base64encode base64decode encodeUrlComponent encodeUrl decodeUrlComponent decodeUrl toMillis fromMillis clone json chunk".split(
    " ",
  ),
);

type Node = {
  type: string;
  value?: string;
  steps?: Node[];
  expressions?: Node[];
  arguments?: Node[];
  body?: Node;
  lhs?: Node;
  rhs?: Node;
  focus?: string;
  index?: string;
  stages?: Node[];
  predicate?: Node[];
  group?: { lhs: Node[][] };
  terms?: { expression: Node }[];
  parts?: (string | { expression: Node })[];
  [key: string]: unknown;
};
// The public 2.3.2 typings omit normalized node types, including path, bind and sort.
const slots: Record<string, string[]> = {
  path: ["steps"],
  bind: ["lhs", "rhs"],
  binary: ["lhs", "rhs"],
  apply: ["lhs", "rhs"],
  unary: ["lhs", "expression", "expressions"],
  function: ["procedure", "arguments"],
  partial: ["procedure", "arguments"],
  lambda: ["body", "arguments", "signature", "thunk"],
  transform: ["pattern", "update", "delete"],
  condition: ["condition", "then", "else"],
  block: ["expressions"],
  sort: ["terms"],
  filter: ["expr"],
  index: [],
  template: ["parts"],
  variable: [],
  name: [],
  string: [],
  number: [],
  value: [],
  regex: [],
  wildcard: [],
  descendant: [],
  parent: [],
  operator: [],
};
const metadata = new Set(
  "type value position name keepArray keepSingletonArray consarray tuple focus index stages predicate group ancestor slot seekingParent".split(
    " ",
  ),
);
function wrapper(value: object, keys: string[]) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key))
      throw Error(`Unsupported JSONata field ${key}. Simplify the expression.`);
  }
}
function checkSlots(n: Node) {
  if (!Object.hasOwn(slots, n.type))
    throw Error(`Unsupported JSONata node ${n.type}. Simplify the expression.`);
  if (n.group) wrapper(n.group, ["lhs", "position"]);
  for (const k of Object.keys(n))
    if (!metadata.has(k) && !slots[n.type].includes(k))
      throw Error(
        `Unsupported JSONata ${n.type} field ${k}. Simplify the expression.`,
      );
}
type Visit = (n: Node, scope: Set<string>, context: boolean) => void;
function stages(n: Node, scope: Set<string>, visit: Visit) {
  for (const key of [n.focus, n.index]) if (key) scope.add(key);
  for (const stage of [...(n.stages ?? []), ...(n.predicate ?? [])]) {
    if (stage.type === "index") {
      checkSlots(stage);
      scope.add(String(stage.value));
    } else visit(stage, scope, true);
  }
  if (n.group)
    for (const pair of n.group.lhs)
      for (const expr of pair) visit(expr, scope, true);
}
function visitChildren(
  n: Node,
  scope: Set<string>,
  context: boolean,
  visit: Visit,
) {
  function child(v: unknown) {
    if (Array.isArray(v)) {
      for (const item of v) child(item);
    } else if (isRecord(v)) visit(v as Node, new Set(scope), context);
  }
  for (const k of slots[n.type]) child(n[k]);
}
class Reads {
  refs = new Set<string>();
  inputs = new Set<string>();
  bare = new Set<string>();
  context = false;
  inputRoot(n: Node | undefined): boolean {
    if (n?.type === "block" && n.expressions?.length === 1)
      return this.inputRoot(n.expressions[0]);
    return n?.type === "variable" && n.value === "inputs";
  }
  path(n: Node, scope: Set<string>, context: boolean) {
    const inner = new Set(scope);
    const [first, second] = n.steps ?? [];
    if (
      this.inputRoot(first) &&
      !scope.has("inputs") &&
      second?.type === "name"
    )
      this.inputs.add(String(second.value));
    for (const [i, step] of (n.steps ?? []).entries())
      this.visit(step, inner, context || i > 0);
    stages(n, inner, this.visit);
  }
  visit: Visit = (n, scope, context) => {
    checkSlots(n);
    if (n.type === "path") return this.path(n, scope, context);
    this.core(n, scope, context);
    stages(n, scope, this.visit);
  };
  core(n: Node, scope: Set<string>, context: boolean) {
    switch (n.type) {
      case "bind":
        return this.bind(n, scope, context);
      case "block": {
        const inner = new Set(scope);
        for (const expr of n.expressions ?? [])
          this.visit(expr, inner, context);
        return;
      }
      case "lambda": {
        const inner = new Set(scope);
        for (const arg of n.arguments ?? []) inner.add(String(arg.value));
        this.visit(n.body as Node, inner, context);
        return;
      }
      case "variable":
        return this.variable(String(n.value), scope, context);
      case "name":
        if (!context) this.bare.add(String(n.value));
        return;
      case "sort":
        return this.sort(n, scope);
      case "template":
        return this.template(n, scope, context);
      default:
        visitChildren(n, scope, context, this.visit);
    }
  }
  sort(n: Node, scope: Set<string>) {
    for (const term of n.terms ?? []) {
      wrapper(term, ["expression", "descending"]);
      this.visit(term.expression, new Set(scope), true);
    }
  }
  template(n: Node, scope: Set<string>, context: boolean) {
    for (const part of n.parts ?? [])
      if (typeof part !== "string") {
        wrapper(part, ["expression", "position"]);
        this.visit(part.expression, new Set(scope), context);
      }
  }
  bind(n: Node, scope: Set<string>, context: boolean) {
    const name = String(n.lhs?.value);
    if (n.rhs?.type === "lambda") scope.add(name);
    this.visit(n.rhs as Node, scope, context);
    scope.add(name);
  }
  variable(name: string, scope: Set<string>, context: boolean) {
    if (name === "$" || (!name && !context)) this.context = true;
    if (name && name !== "$" && !scope.has(name)) this.refs.add(name);
  }
}
export function compileExpression(source: string) {
  const compiled = jsonata(source);
  const node = compiled.ast() as unknown as Node;
  return { source, compiled, ...expressionReads(node) };
}
export function expressionReads(node: Node) {
  const reads = new Reads();
  reads.visit(node, new Set(), false);
  const literal =
    node.type === "lambda" &&
    Object.keys(node).every((key) =>
      ["type", "position", "signature", "arguments", "body"].includes(key),
    );
  return {
    literal,
    refs: [...reads.refs],
    inputs: [...reads.inputs],
    bare: [...reads.bare],
    context: reads.context,
  };
}
export function lines(v: unknown) {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((item) => typeof item === "string"))
    return v.join("\n");
}
