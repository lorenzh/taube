import { isRecord } from "./shared/record.ts";
import { type Fields, fields, type Problem } from "./workflow-format.ts";
import { parseWorkflowJson } from "./workflow-json.ts";
export function workflowInputs(
  declarations: Fields,
  pairs: string[],
  problems: Problem[],
) {
  const values: Fields = Object.create(null);
  const given = new Set<string>();
  const report = (name: string, rule: string, message: string) =>
    problems.push({ path: `inputs.${name}`, rule, message });
  for (const [name, d] of Object.entries(declarations)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      report(name, "input-name", "Use an identifier for the input name.");
    if (
      !isRecord(d) ||
      typeof d.type !== "string" ||
      !Object.hasOwn(d, "default")
    )
      continue;
    if (d.type !== "json" && typeof d.default !== d.type)
      report(name, "input-default", `Supply a default of type ${d.type}.`);
    else values[name] = d.default;
  }
  for (const pair of pairs) supply(pair);
  return values;
  function supply(pair: string) {
    const at = pair.indexOf("=");
    const name = at < 0 ? pair : pair.slice(0, at);
    if (at < 0) report(name, "input", "Write --input NAME=VALUE.");
    else if (given.has(name))
      report(name, "input-duplicate", `Supply ${name} once.`);
    else if (!Object.hasOwn(declarations, name))
      report(name, "unknown-input", `Declare input ${name} first.`);
    else valueFor(name, pair.slice(at + 1));
    given.add(name);
  }
  function valueFor(name: string, text: string) {
    const type = fields(declarations[name]).type ?? declarations[name];
    if (typeof type !== "string") return;
    try {
      values[name] = inputValue(type, text);
    } catch {
      report(name, "input-value", `Supply ${name} as ${type}.`);
    }
  }
}
function inputValue(type: unknown, text: string) {
  if (type === "string") return text;
  if (type === "boolean" && !["true", "false"].includes(text)) throw Error();
  const v = parseWorkflowJson(text);
  if (type !== "json" && typeof v !== type) throw Error();
  return v;
}

export function checkRequiredInputs(
  names: Iterable<string>,
  inputs: Fields,
  problem: (path: string, rule: string, message: string) => void,
) {
  for (const name of names)
    if (!Object.hasOwn(inputs, name))
      problem(
        `inputs.${name}`,
        "required-input",
        `Supply --input ${name}=VALUE.`,
      );
}
