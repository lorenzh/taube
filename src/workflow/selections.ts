// Keep authored references separate from effective prompt fields. Only the
// outer definition owns settings, including those used inside repeat bodies.
import { isRecord } from "../shared/record.ts";
import { type Fields, fields, type Problem } from "../workflow-format.ts";
import { workflowEntries } from "../workflow-json.ts";

const keys = ["agent", "model", "effort"] as const;
type Key = (typeof keys)[number];
type Field =
  | { kind: "omitted" }
  | { kind: "fixed"; value: string }
  | { kind: "default" | "required"; setting: string };
type Declaration = {
  name: string;
  type: Key;
  description: string;
  required: boolean;
  default?: string;
  consumedBy: string[];
};
type Step = { id: string } & Record<Key, Field>;
export type Prompt = {
  path: string;
  step: Fields;
  summary: { agent: string; readOnly: boolean };
  id: string;
};
export type SettingSource = { overrides?: string[] } | { saved: unknown };

export class Selections {
  settings = new Map<string, Declaration>();
  steps: Step[] = [];
  prompts: Prompt[] = [];
  dynamic: { path: string; step: Fields }[] = [];
  problems: Problem[];
  constructor(problems: Problem[]) {
    this.problems = problems;
  }

  declare(raw: Fields) {
    for (const [name, value] of workflowEntries(raw)) {
      const d = fields(value);
      if (!name || /[\s=]/.test(name))
        this.problems.push({
          path: `settings.${name}`,
          rule: "setting-name",
          message: "Use a nonempty setting key without whitespace or =.",
        });
      if (Object.hasOwn(d, "default") === Object.hasOwn(d, "required"))
        this.problems.push({
          path: `settings.${name}`,
          rule: "setting-value",
          message: "Declare exactly one of default or required: true.",
        });
      this.settings.set(name, {
        name,
        type: d.type as Key,
        description: typeof d.description === "string" ? d.description : "",
        required: d.required === true,
        ...(typeof d.default === "string" && { default: d.default }),
        consumedBy: [],
      });
    }
  }

  inspect(path: string, step: Fields) {
    if (Object.hasOwn(step, "workflow")) this.dynamic.push({ path, step });
    const id =
      path.slice(6).replaceAll(".steps.", "#*.") +
      (step.spread === undefined ? "" : "[*]");
    const field = (key: Key): Field => {
      const value = step[key];
      if (typeof value === "string") return { kind: "fixed", value };
      const setting = fields(value).$setting;
      if (typeof setting !== "string") return { kind: "omitted" };
      const d = this.settings.get(setting);
      if (!d || d.type !== key) {
        this.problems.push({
          path: `${path}.${key}`,
          rule: "setting-reference",
          message: `${path}.${key}: declare "${setting}" as a ${key} setting in the outer workflow. Generated steps must use literals.`,
        });
        return { kind: "omitted" };
      }
      if (!d.consumedBy.includes(id)) d.consumedBy.push(id);
      return { kind: d.required ? "required" : "default", setting };
    };
    this.steps.push({
      id,
      agent: field("agent"),
      model: field("model"),
      effort: field("effort"),
    });
  }

  invalid(name: string, message: string) {
    this.problems.push({ path: `settings.${name}`, rule: "setting", message });
  }

  restore(saved: unknown) {
    const values: Record<string, string> = Object.create(null);
    if (saved === undefined && !this.settings.size) return values;
    if (!isRecord(saved))
      this.invalid("", "Missing or invalid saved resolvedSettings.");
    for (const [name, value] of Object.entries(fields(saved))) {
      if (!this.settings.has(name) || typeof value !== "string")
        this.invalid(name, `Invalid saved resolvedSettings entry "${name}".`);
      else values[name] = value;
    }
    return values;
  }

  overrides(pairs: string[]) {
    const values: Record<string, string> = Object.create(null);
    for (const pair of pairs) {
      const index = pair.indexOf("=");
      const name = pair.slice(0, Math.max(index, 0));
      if (!name || /\s/.test(name))
        this.invalid(name, "Write --set KEY=VALUE.");
      else if (!this.settings.has(name))
        this.invalid(
          name,
          `Unknown setting "${name}". Declare it before using --set.`,
        );
      else if (Object.hasOwn(values, name))
        this.invalid(name, `Supply --set ${name} only once.`);
      else values[name] = pair.slice(index + 1);
    }
    for (const d of this.settings.values())
      if (d.default !== undefined) values[d.name] ??= d.default;
    return values;
  }

  values(source: SettingSource) {
    const saved = "saved" in source;
    const values = saved
      ? this.restore(source.saved)
      : this.overrides(source.overrides ?? []);
    for (const d of this.settings.values()) {
      if (values[d.name]?.trim()) continue;
      const fix = saved
        ? "Restore the saved resolvedSettings."
        : `Supply --set ${d.name}=VALUE.`;
      const consumers = this.prompts.filter(
        ({ step }) => fields(step[d.type]).$setting === d.name,
      );
      if (!consumers.length)
        this.invalid(
          d.name,
          `Missing or empty ${d.type} setting "${d.name}". ${fix}`,
        );
      for (const { path, step } of consumers) {
        const agent = effectiveStep(step, values).agent;
        const field = `${path}.${d.type}`;
        this.problems.push({
          path: field,
          rule: "required-setting",
          message: `${field} (agent ${agent || "unknown"}): missing or empty setting "${d.name}". ${fix}`,
        });
      }
    }
    return values;
  }
}

export function effectiveStep(step: Fields, values: Record<string, string>) {
  const effective = { ...step };
  for (const key of keys) {
    const reference = fields(step[key]).$setting;
    if (typeof reference === "string") effective[key] = values[reference];
  }
  return effective;
}
