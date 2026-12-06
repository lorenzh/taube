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
};

type Node = { type?: string; value?: unknown; [key: string]: unknown };

function walk(
  node: unknown,
  scope: Set<string>,
  out: { refs: Set<string>; inputs: Set<string> },
) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, scope, out);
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
        walk(child, scope, out);
    }
  };
  if (ast.type === "variable") {
    const name = String(ast.value);
    // "" is the context `$` and "$" is the root `$$`.
    if (name !== "" && name !== "$" && !scope.has(name)) out.refs.add(name);
    children();
  } else if (ast.type === "bind") {
    const name = String((ast.lhs as Node).value);
    // A function may call itself by the name it is bound to.
    if ((ast.rhs as Node)?.type === "lambda") scope.add(name);
    walk(ast.rhs, scope, out);
    children("lhs", "rhs");
    scope.add(name);
  } else if (ast.type === "block") {
    walk(ast.expressions, new Set(scope), out);
    children("expressions");
  } else if (ast.type === "lambda") {
    const inner = new Set(scope);
    for (const argument of ast.arguments as Node[])
      inner.add(String(argument.value));
    walk(ast.body, inner, out);
    children("arguments", "body", "signature");
  } else {
    if (ast.type === "path") {
      const [first, second] = ast.steps as Node[];
      if (
        first?.type === "variable" &&
        first.value === "inputs" &&
        second?.type === "name"
      )
        out.inputs.add(String(second.value));
    }
    children();
  }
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

export function parseExpr(source: string): Expr {
  const out = { refs: new Set<string>(), inputs: new Set<string>() };
  walk(jsonata(source).ast(), new Set(), out);
  return { source, refs: [...out.refs], inputs: [...out.inputs] };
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
