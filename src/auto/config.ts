import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "../home.ts";
import { type Target, targets } from "../targets.ts";

export type Rung = {
  id: string;
  target: Target["id"];
  model: string;
  effort: string | null;
};
export type Difficulty = "easy" | "medium" | "hard";
export type ProfileAdapter = {
  type: "openai-compatible";
  baseUrl: string;
  model: string;
  keyEnv: string;
};
export type AutoConfig = {
  ladder: Rung[];
  start: Record<Difficulty, string>;
  adapters: { profile: ProfileAdapter };
};

export async function readAutoConfig(
  home = taubeHome(),
  env = process.env,
): Promise<AutoConfig> {
  const file = join(home, "config.json");
  function invalid(key: string): never {
    throw new Error(`Invalid or missing setting in ${file} at ${key}.`);
  }
  function record(value: unknown, key: string) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      invalid(key);
    return value as Record<string, unknown>;
  }
  function string(value: unknown, key: string) {
    if (typeof value !== "string" || !value.trim()) invalid(key);
    return value;
  }
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, "utf8"));
  } catch {
    invalid("auto");
  }
  const auto = record(record(data, "auto").auto, "auto");
  if (!Array.isArray(auto.ladder) || !auto.ladder.length)
    invalid("auto.ladder");
  const ids = new Set<string>();
  const ladder = auto.ladder.map((value, index): Rung => {
    const key = `auto.ladder[${index}]`;
    const rung = record(value, key);
    const id = string(rung.id, `${key}.id`);
    if (ids.has(id)) invalid(`${key}.id`);
    ids.add(id);
    const target = targets.find((t) => t.id === rung.target);
    if (!target) invalid(`${key}.target`);
    return {
      id,
      target: target.id,
      model: string(rung.model, `${key}.model`),
      effort:
        rung.effort === null ? null : string(rung.effort, `${key}.effort`),
    };
  });
  const starts = record(auto.start, "auto.start");
  function startId(level: Difficulty) {
    const key = `auto.start.${level}`;
    const id = string(starts[level], key);
    if (!ids.has(id)) invalid(key);
    return id;
  }
  const prefix = "auto.adapters.profile";
  const profile = record(
    record(auto.adapters, "auto.adapters").profile,
    prefix,
  );
  if (profile.type !== "openai-compatible") invalid(`${prefix}.type`);
  const keyEnv = string(profile.keyEnv, `${prefix}.keyEnv`);
  if (!Object.hasOwn(env, keyEnv)) invalid(`${prefix}.keyEnv`);
  string(env[keyEnv], `${prefix}.keyEnv`);
  return {
    ladder,
    start: {
      easy: startId("easy"),
      medium: startId("medium"),
      hard: startId("hard"),
    },
    adapters: {
      profile: {
        type: profile.type,
        keyEnv,
        baseUrl: string(profile.baseUrl, `${prefix}.baseUrl`),
        model: string(profile.model, `${prefix}.model`),
      },
    },
  };
}
