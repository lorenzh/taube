import type { Difficulty, ProfileAdapter } from "./config.ts";
import { decide } from "./decision.ts";

const enumeration = <const T extends string[]>(...values: T) => ({
  type: "string" as const,
  enum: values,
});
const object = <T extends Record<string, Schema>>(properties: T) => ({
  type: "object" as const,
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
type Schema =
  | { type: "string"; enum?: readonly string[] }
  | { type: "boolean" | "number" }
  | { type: "object"; properties: Record<string, Schema> }
  | { type: "array"; items: Schema };
type Value<S> = S extends { enum: readonly (infer E)[] }
  ? E
  : S extends { type: "number" }
    ? number
    : S extends { type: "boolean" }
      ? boolean
      : S extends { type: "string" }
        ? string
        : S extends { items: infer I }
          ? Value<I>[]
          : S extends { properties: infer P }
            ? { [K in keyof P]: Value<P[K]> }
            : never;

const bool = { type: "boolean" } as const;
const schema = object({
  kind: enumeration("change", "investigate", "review", "prose", "ops", "other"),
  difficulty: enumeration("easy", "medium", "hard"),
  confidence: { type: "number" } as const,
  failure_cost: enumeration("low", "medium", "high"),
  failure_reason: enumeration(
    "none",
    "security",
    "data_integrity",
    "business_logic",
  ),
  needs: object({ write: bool, shell: bool, web: bool }),
  acceptance_criteria: {
    type: "array",
    items: object({
      text: { type: "string" },
      required: bool,
      checkable_by: enumeration("diff", "response", "runtime"),
    }),
  } as const,
  task_type: enumeration(
    "code.bugfix",
    "code.feature",
    "code.refactor",
    "code.test",
    "code.explain",
    "investigation",
    "review",
    "spec",
    "planning",
    "ops",
    "design.ui",
    "design.visual",
    "design.3d",
    "writing",
    "research",
    "data",
    "other",
  ),
});
export type Profile = Value<typeof schema>;

function matches(value: unknown, node: Schema): boolean {
  switch (node.type) {
    case "array":
      return (
        Array.isArray(value) && value.every((item) => matches(item, node.items))
      );
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
      const record = value as Record<string, unknown>;
      return (
        Object.keys(record).length === Object.keys(node.properties).length &&
        Object.entries(node.properties).every(
          ([key, field]) =>
            Object.hasOwn(record, key) && matches(record[key], field),
        )
      );
    }
    case "string":
      return (
        typeof value === "string" && (!node.enum || node.enum.includes(value))
      );
    default:
      return typeof value === node.type;
  }
}
function valid(value: unknown): value is Profile {
  if (!matches(value, schema)) return false;
  const profile = value as Profile;
  return (
    profile.confidence >= 0 &&
    profile.confidence <= 1 &&
    profile.acceptance_criteria.length <= 8 &&
    profile.acceptance_criteria.every(({ text }) => {
      const length = Array.from(text).length;
      return length >= 1 && length <= 200;
    })
  );
}
export function effectiveDifficulty({
  difficulty,
  confidence,
}: Pick<Profile, "difficulty" | "confidence">): Difficulty {
  if (confidence >= 0.5) return difficulty;
  return difficulty === "easy" ? "medium" : "hard";
}
export function profileBrief(
  adapter: ProfileAdapter,
  brief: string,
  env = process.env,
) {
  return decide(
    adapter,
    {
      instruction:
        "Classify the user's brief for a coding agent. Estimate its difficulty, the cost and reason for failure, required capabilities and acceptance criteria. Report confidence from 0 to 1 and up to eight criteria of 1 to 200 characters each.",
      input: brief,
      schema,
      deadlineMs: 20_000,
      validate: valid,
      freeText: (profile) =>
        profile.acceptance_criteria.map(({ text }) => text),
    },
    env,
  );
}
