// biome-ignore-all lint/suspicious/noTemplateCurlyInString: workflow prompts use ${} placeholders.
// Parsing and static checks for workflow expressions (JSONata) and prompts.
import jsonata from "jsonata";

/** JSONata built-ins that an expression may call. */
export const builtins = new Set(
  "sum count max min average string substring substringBefore substringAfter lowercase uppercase length trim pad match contains replace split join formatNumber formatBase formatInteger parseInteger number floor ceil round abs sqrt power boolean not map zip filter single reduce sift keys lookup append exists spread merge reverse each error assert type sort distinct base64encode base64decode encodeUrlComponent encodeUrl decodeUrlComponent decodeUrl toMillis fromMillis clone".split(
    " ",
  ),
);
/** Built-ins that would make a result depend on more than its inputs. */
export const removed = ["eval", "now", "millis", "random", "shuffle"];
/** Functions the engine adds. */
export const added = ["json", "chunk"];

export type Expr = {
  source: string;
  /** Variables the expression reads that it does not bind itself. */
  refs: string[];
  /** Names read as `$inputs.NAME`. */
  inputs: string[];
  /** Bare names that have no context to read from. */
  bare: string[];
  /** Variables that are read as a value, not only called. */
  values: string[];
};

type Node = { type?: string; value?: unknown; [key: string]: unknown };

type Found = {
  refs: Set<string>;
  inputs: Set<string>;
  bare: Set<string>;
  values: Set<string>;
};
/** Keys whose expressions are evaluated once per item of the node's value. */
const perItem = ["predicate", "stages", "group", "terms"];

/**
 * Collect what an expression reads. `context` says whether a bare name has
 * something to read: it has inside a path step, a predicate or a sort term,
 * and it has not at the top of an expression, where the input is empty.
 */
function walk(node: unknown, scope: Set<string>, out: Found, context: boolean) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, scope, out, context);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const ast = node as Node;
  // Every node can carry predicates, stages or a group besides its own
  // operands, so the walk visits all keys except the ones handled by hand.
  const children = (...handled: string[]) => {
    for (const [key, child] of Object.entries(ast)) {
      if (
        key !== "type" &&
        key !== "value" &&
        key !== "position" &&
        !handled.includes(key)
      )
        walk(child, scope, out, context || perItem.includes(key));
    }
  };
  const read = (name: string, called: boolean) => {
    // "" is the context `$` and "$" is the root `$$`.
    if (name === "" || name === "$" || scope.has(name)) return;
    out.refs.add(name);
    if (!called) out.values.add(name);
  };
  if (ast.type === "variable") {
    read(String(ast.value), false);
    children();
  } else if (ast.type === "function" || ast.type === "partial") {
    const procedure = ast.procedure as Node;
    if (procedure?.type === "variable") {
      read(String(procedure.value), true);
      children("procedure");
    } else children();
  } else if (ast.type === "name") {
    if (!context) out.bare.add(String(ast.value));
    children();
  } else if (ast.type === "bind") {
    const name = String((ast.lhs as Node).value);
    // A function may call itself by the name it is bound to.
    if ((ast.rhs as Node)?.type === "lambda") scope.add(name);
    walk(ast.rhs, scope, out, context);
    children("lhs", "rhs");
    scope.add(name);
  } else if (ast.type === "block") {
    walk(ast.expressions, new Set(scope), out, context);
    children("expressions");
  } else if (ast.type === "lambda") {
    const inner = new Set(scope);
    for (const argument of ast.arguments as Node[])
      inner.add(String(argument.value));
    walk(ast.body, inner, out, context);
    children("arguments", "body", "signature");
  } else if (ast.type === "path") {
    const steps = ast.steps as Node[];
    const [first, second] = steps;
    if (
      first?.type === "variable" &&
      first.value === "inputs" &&
      second?.type === "name"
    )
      out.inputs.add(String(second.value));
    // `@$v` and `#$i` bind a variable for the steps that follow.
    const inner = new Set(scope);
    steps.forEach((step, index) => {
      walk(step, inner, out, context || index > 0);
      for (const key of ["focus", "index"])
        if (typeof step?.[key] === "string") inner.add(step[key] as string);
      for (const stage of (step?.stages as Node[] | undefined) ?? [])
        if (stage.type === "index") inner.add(String(stage.value));
    });
    const outerScope = scope;
    scope = inner;
    children("steps");
    scope = outerScope;
  } else children();
}

/** An expression is one string, or lines that are joined with newlines. */
export function expressionSource(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (
    Array.isArray(value) &&
    value.length &&
    value.every((line) => typeof line === "string")
  )
    return value.join("\n");
}

/** Whether the source is one function literal. */
export function isFunction(source: string) {
  return jsonata(source).ast().type === "lambda";
}

export function parseExpr(source: string): Expr {
  const out: Found = {
    refs: new Set(),
    inputs: new Set(),
    bare: new Set(),
    values: new Set(),
  };
  walk(jsonata(source).ast(), new Set(), out, false);
  return {
    source,
    refs: [...out.refs],
    inputs: [...out.inputs],
    bare: [...out.bare],
    values: [...out.values],
  };
}

/** Split a prompt into literal text and `${expression}` parts. */
export function templateParts(template: string) {
  const parts: (string | { source: string })[] = [];
  let text = "";
  let at = 0;
  while (at < template.length) {
    if (template.startsWith("$${", at)) {
      text += "${";
      at += 3;
    } else if (template.startsWith("${", at)) {
      let depth = 1;
      let end = at + 2;
      let quote = "";
      for (; end < template.length && depth; end++) {
        const char = template[end];
        if (quote) {
          if (char === "\\" && quote !== "`") end++;
          else if (char === quote) quote = "";
        } else if (char === "'" || char === '"' || char === "`") quote = char;
        else if (char === "{") depth++;
        else if (char === "}") depth--;
      }
      if (depth)
        throw new Error("Unclosed ${ in prompt. Write $${ for a literal ${.");
      parts.push(text, { source: template.slice(at + 2, end - 1) });
      text = "";
      at = end;
    } else text += template[at++];
  }
  parts.push(text);
  return parts;
}

/** JSONata's $boolean, for a value that has already left the expression. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(truthy);
  if (value !== null && typeof value === "object")
    return Object.keys(value).length > 0;
  return Boolean(value);
}
