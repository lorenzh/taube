import { checkWorkflowValue, type Fields, fields } from "./workflow-format.ts";
import { asJson, type Json, valueBytes } from "./workflow-value.ts";

// Consume an entire quoted string, including escaped quotes.
function stringEnd(s: string, i: number) {
  while (++i < s.length) {
    if (s[i] === '"') return i + 1;
    if (s[i] === "\\") i++;
  }
  return s.length;
}
function containerEnd(s: string, i: number) {
  const closes = [s[i] === "[" ? "]" : "}"];
  while (++i < s.length) {
    const c = s[i];
    if (c === '"') i = stringEnd(s, i) - 1;
    else if (c === "[") closes.push("]");
    else if (c === "{") closes.push("}");
    else if (c === closes.at(-1)) {
      closes.pop();
      if (!closes.length) return i + 1;
    }
  }
  return s.length;
}
function candidateEnd(s: string, i: number, scalar: RegExp) {
  const c = s[i];
  if (c === "[" || c === "{") return containerEnd(s, i);
  if (c === '"') return stringEnd(s, i);
  if (c === "]" || c === "}") return i + 1;
  scalar.lastIndex = i;
  return scalar.test(s) ? scalar.lastIndex : i;
}
// Candidates never overlap. A broken final span supersedes every earlier one.
export function lastReplyValue(s: string): Json {
  let start = -1,
    end = 0,
    fenced = false;
  const fence = /```[^\n]*\n?/y;
  const scalar =
    /(?<![\w.])(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.])/y;
  for (let i = 0; i < s.length; ) {
    fence.lastIndex = i;
    if ((i === 0 || s[i - 1] === "\n") && fence.test(s)) {
      if (!fenced) {
        start = i;
        end = fence.lastIndex;
      }
      fenced = !fenced;
      i = fence.lastIndex;
      continue;
    }
    const next = candidateEnd(s, i, scalar);
    if (next === i) {
      i++;
      continue;
    }
    start = i;
    end = next;
    i = next;
  }
  if (start < 0) throw Error("No JSON object or array found in the reply.");
  try {
    return asJson(JSON.parse(s.slice(start, end)));
  } catch {
    throw Error("Malformed final JSON value in the reply.");
  }
}
export function checkedValue(schema: Fields, value: Json) {
  const faults: string[] = [];
  checkWorkflowValue(schema, value, (path, _rule, message) =>
    faults.push(`${path}: ${message}`),
  );
  if (faults.length) throw Error(faults.join("\n"));
  return value;
}
export function stubValue(schema: Fields): Json {
  let remaining = valueBytes;
  function reserve(count: number) {
    remaining -= count;
    if (remaining < 0) throw Error("Schema stub exceeds the value size limit.");
  }
  function generate(s: Fields): Json {
    reserve(1);
    const types = Array.isArray(s.type) ? s.type : [s.type ?? "null"];
    const choices = Object.hasOwn(s, "const") ? [s.const] : s.enum;
    const candidates = Array.isArray(choices)
      ? choices.map((v) => () => asJson(v))
      : types.map((type) => () => example(s, type));
    for (const candidate of candidates) {
      try {
        return checkedValue(s, candidate());
      } catch {
        /* Try the next permitted type or enum entry. */
      }
    }
    throw Error("Supply a stub value matching the schema.");
  }
  function example(s: Fields, type: unknown): Json {
    if (type === "object") return requiredObject(s, generate);
    if (type === "array") {
      const n = Number(s.minItems ?? 0);
      reserve(n);
      return Array.from({ length: n }, () => generate(fields(s.items)));
    }
    if (type === "string") {
      const n = Number(s.minLength ?? 0);
      reserve(n);
      return "x".repeat(n);
    }
    if (type === "number" || type === "integer") return numericExample(s, type);
    return type === "boolean" ? false : null;
  }
  return generate(schema);
}

function requiredObject(s: Fields, generate: (s: Fields) => Json) {
  const properties = fields(s.properties);
  return Object.fromEntries(
    ((s.required ?? []) as string[]).map((name) => [
      name,
      generate(
        fields(
          Object.hasOwn(properties, name)
            ? properties[name]
            : s.additionalProperties,
        ),
      ),
    ]),
  );
}
function numericExample(s: Fields, type: string) {
  const n = Math.max(
    Number(s.minimum ?? -Infinity),
    Math.min(0, Number(s.maximum ?? Infinity)),
  );
  if (type === "number") return n;
  return n < 0 ? Math.floor(n) : Math.ceil(n);
}
