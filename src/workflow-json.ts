// JavaScript enumerates integer-like keys first. Retain the source order.
const order = new WeakMap<object, string[]>();
export function workflowEntries(
  record: Record<string, unknown>,
): [string, unknown][] {
  return (order.get(record) ?? Object.keys(record)).map((name) => [
    name,
    record[name],
  ]);
}
export class WorkflowJsonError extends Error {
  path: string;
  rule: string;
  constructor(path: string, rule: string, message: string) {
    super(message);
    this.path = path;
    this.rule = rule;
  }
}
export function parseWorkflowJson(text: string): unknown {
  // Sticky matching avoids rescanning prefixes. JSON.parse only sees individual
  // scalar tokens. Objects keep their own member set while they are being read.
  const tokens =
    /[ \t\r\n]*("(?:[^"\\]|\\[\s\S])*"|[{}[\],:]|[^ \t\r\n{}[\],:"]+)/y;
  let at = 0;
  let token = "";
  let position = 0;
  function advance() {
    tokens.lastIndex = at;
    const match = tokens.exec(text);
    if (!match && !/^[ \t\r\n]*$/.test(text.slice(at)))
      fail("Use a valid JSON token");
    token = match?.[1] ?? "";
    if (match) at = tokens.lastIndex;
    position = at - token.length;
  }
  function fail(message: string): never {
    throw Error(`${message} at position ${position}.`);
  }
  function take(expected: string) {
    if (token !== expected) fail(`Write ${expected}`);
    advance();
  }
  function record(path: string) {
    const value: Record<string, unknown> = Object.create(null);
    const names: string[] = [];
    take("{");
    while (token !== "}") {
      if (!token.startsWith('"')) fail("Quote the object key");
      const name: string = JSON.parse(token);
      const child = path ? `${path}.${name}` : name;
      if (Object.hasOwn(value, name))
        throw new WorkflowJsonError(
          child,
          "duplicate-key",
          `Remove duplicate key ${token} at position ${position}.`,
        );
      names.push(name);
      advance();
      take(":");
      value[name] = read(child);
      if (!comma("}")) break;
    }
    take("}");
    order.set(value, names);
    return value;
  }
  function comma(close: string) {
    if (token === close) return false;
    take(",");
    if (token === close) fail("Remove the trailing comma");
    return true;
  }
  function array(path: string) {
    const value: unknown[] = [];
    take("[");
    while (token !== "]") {
      value.push(read(`${path}[${value.length}]`));
      if (!comma("]")) break;
    }
    take("]");
    return value;
  }
  function read(path: string): unknown {
    if (token === "{") return record(path);
    if (token === "[") return array(path);
    if (!token) fail("Supply a JSON value");
    const v = JSON.parse(token);
    if (typeof v === "number" && !Number.isFinite(v))
      fail("Use a finite JSON number");
    advance();
    return v;
  }
  advance();
  const result = read("");
  if (token) fail("Remove trailing text");
  return result;
}
