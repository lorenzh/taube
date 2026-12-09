import format from "../schemas/workflow-v1.json" with { type: "json" };

export type Fields = Record<string, unknown>;
export type Problem = { path: string; rule: string; message: string };
export function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function fields(value: unknown): Fields {
  return object(value) ? value : {};
}
export const limitSpecs = format.$defs.limits.properties;
export function defaultLimits() {
  return Object.fromEntries(
    Object.entries(limitSpecs).map(([name, spec]) => [name, spec.default]),
  );
}

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema | boolean;
  items?: Schema;
  $ref?: string;
  anyOf?: Schema[];
  const?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  maxLength?: number;
  minItems?: number;
  minLength?: number;
  minProperties?: number;
  uniqueItems?: boolean;
};
const definitions: Record<string, Schema> = format.$defs;
function matchesType(value: unknown, type: string | string[]): boolean {
  if (Array.isArray(type)) return type.some((t) => matchesType(value, t));
  if (type === "null") return value === null;
  if (type === "object") return object(value);
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  return typeof value === type;
}
// JSON object member order has no bearing on uniqueness.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (object(value))
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
function objectProblems(
  schema: Schema,
  value: Fields,
  path: string,
  report: Report,
) {
  for (const name of schema.required ?? []) {
    if (!Object.hasOwn(value, name))
      report(child(path, name), "required", `Supply ${name}.`);
  }
  if (Object.keys(value).length < (schema.minProperties ?? 0))
    report(path, "steps", "Supply a non-empty steps object.");
  for (const [name, v] of Object.entries(value)) {
    const p = child(path, name);
    const declared =
      schema.properties && Object.hasOwn(schema.properties, name);
    const rule = declared
      ? schema.properties?.[name]
      : schema.additionalProperties;
    if (rule === false)
      report(p, "unknown-key", `Remove unsupported key ${name}.`);
    else if (rule && typeof rule === "object") check(rule, v, p, report);
  }
}
function arrayProblems(
  schema: Schema,
  value: unknown[],
  path: string,
  report: Report,
) {
  if (value.length < (schema.minItems ?? 0))
    report(path, "length", `Supply at least ${schema.minItems} items.`);
  if (value.length > (schema.maxItems ?? Infinity))
    report(path, "length", `Use at most ${schema.maxItems} items.`);
  if (schema.uniqueItems && new Set(value.map(canonical)).size !== value.length)
    report(path, "unique", "Remove repeated values.");
  if (schema.items)
    for (const [i, v] of value.entries())
      check(schema.items, v, `${path}[${i}]`, report);
}
type Report = (path: string, rule: string, message: string) => void;
function child(path: string, name: string) {
  return path ? `${path}.${name}` : name;
}
function alternative(
  options: Schema[],
  value: unknown,
  path: string,
  report: Report,
) {
  // Select the discriminated step before checking its fields so authors see the offending key.
  if (options[0].$ref === "#/$defs/prompt") {
    const keys = ["prompt", "transform", "repeat", "workflow"].filter((k) =>
      Object.hasOwn(fields(value), k),
    );
    if (keys.length !== 1)
      return report(
        path,
        "step-kind",
        "Write exactly one of prompt, transform, repeat or workflow.",
      );
    if (keys[0] === "workflow")
      return report(
        child(path, "workflow"),
        "phase",
        "Replace the dynamic workflow with phase-one steps.",
      );
    return check(definitions[keys[0]], value, path, report);
  }
  const candidates = options.map((s) => {
    const issues: Problem[] = [];
    check(s, value, path, (path, rule, message) =>
      issues.push({ path, rule, message }),
    );
    return { s, issues };
  });
  if (candidates.some((c) => !c.issues.length)) return;
  const best =
    candidates.find((c) => c.s.type && matchesType(value, c.s.type)) ??
    candidates.at(-1);
  for (const p of best?.issues ?? []) report(p.path, p.rule, p.message);
}
function scalarProblems(s: Schema, v: unknown, path: string, report: Report) {
  if (Object.hasOwn(s, "const") && canonical(s.const) !== canonical(v))
    report(path, "const", `Write ${JSON.stringify(s.const)}.`);
  if (s.enum && !s.enum.some((item) => canonical(item) === canonical(v)))
    report(path, "enum", `Choose one of ${JSON.stringify(s.enum)}.`);
  if (
    typeof v === "number" &&
    (v < (s.minimum ?? -Infinity) || v > (s.maximum ?? Infinity))
  )
    report(
      path,
      "range",
      `Use a value from ${s.minimum} to ${s.maximum ?? "the configured maximum"}.`,
    );
  if (typeof v === "string") stringLength(s, [...v].length, path, report);
}
function stringLength(s: Schema, length: number, path: string, report: Report) {
  if (length < (s.minLength ?? 0))
    report(path, "length", `Use at least ${s.minLength} characters.`);
  if (length > (s.maxLength ?? Infinity))
    report(path, "length", `Use at most ${s.maxLength} characters.`);
}
function check(s: Schema, v: unknown, path: string, report: Report): void {
  if (s.$ref) check(definitions[s.$ref.slice(8)], v, path, report);
  if (s.anyOf) alternative(s.anyOf, v, path, report);
  else if (s.type && !matchesType(v, s.type))
    report(path, "type", `Use a JSON ${s.type}.`);
  else {
    scalarProblems(s, v, path, report);
    if (object(v)) objectProblems(s, v, path, report);
    if (Array.isArray(v)) arrayProblems(s, v, path, report);
  }
}
export function checkFormat(value: unknown, report: Report) {
  check(format, value, "", report);
}

export function checkWorkflowValue(
  schema: Fields,
  value: unknown,
  report: Report,
) {
  check(schema, value, "$", report);
}
