import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Rung, readAutoConfig } from "../src/auto/config.ts";

let home: string;
const env = { TEST_KEY: "fake-key" };
const rung: Rung = {
  id: "__proto__",
  model: "m",
  target: "codex",
  effort: null,
};
const adapter = {
  type: "openai-compatible" as const,
  baseUrl: "http://localhost",
  model: "m",
  keyEnv: "TEST_KEY",
};
const start = { easy: rung.id, medium: rung.id, hard: rung.id };
const auto = { ladder: [rung], start, adapters: { profile: adapter } };
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "auto-config-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));
test("read configuration preserves order and ignores unknown keys", async () => {
  const ladder: Rung[] = [
    rung,
    { ...rung, id: "1", target: "grok", effort: "high" },
  ];
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      auto: {
        ...auto,
        ladder: ladder.map((x) => ({ ...x, other: true })),
        unknown: true,
      },
    }),
  );
  expect(await readAutoConfig(home, env)).toEqual({ ...auto, ladder });
});
const cases: [string, unknown][] = [
  ["auto", undefined],
  ["auto", "{"],
  ["auto", {}],
  ["auto", []],
  ["auto", { auto: null }],
  ["auto.ladder", { ladder: [] }],
  ["auto.ladder", { ladder: null }],
  ["auto.ladder[0]", { ladder: [false] }],
  ...["id", "model", "target", "effort"].flatMap((key) =>
    [undefined, " ", 42].map(
      (value) =>
        [`auto.ladder[0].${key}`, { ladder: [{ ...rung, [key]: value }] }] as [
          string,
          unknown,
        ],
    ),
  ),
  ["auto.ladder[0].target", { ladder: [{ ...rung, target: "unknown" }] }],
  ["auto.ladder[1].id", { ladder: [rung, rung] }],
  ["auto.start", { start: [] }],
  ["auto.start.hard", { start: { ...start, hard: "absent" } }],
  ["auto.start.easy", { start: { ...start, easy: undefined } }],
  ["auto.adapters", { adapters: null }],
  ["auto.adapters.profile", { adapters: {} }],
  ...Object.keys(adapter).map(
    (key) =>
      [
        `auto.adapters.profile.${key}`,
        {
          adapters: {
            profile: { ...adapter, [key]: key === "type" ? "other" : " " },
          },
        },
      ] as [string, unknown],
  ),
];
test.each(cases)(
  "invalid configuration names file and %s",
  async (key, patch) => {
    const file = join(home, "config.json");
    if (patch !== undefined)
      await writeFile(
        file,
        typeof patch === "string"
          ? patch
          : JSON.stringify(
              key === "auto"
                ? patch
                : { auto: { ...auto, ...(patch as object) } },
            ),
      );
    const error = await readAutoConfig(home, env).catch(
      (e: Error) => e.message,
    );
    expect(error).toContain(file);
    expect(error).toContain(key);
  },
);
test.each([{}, { TEST_KEY: "" }, { TEST_KEY: "  " }])(
  "missing or empty credential",
  async (env) => {
    await writeFile(join(home, "config.json"), JSON.stringify({ auto }));
    await expect(readAutoConfig(home, env)).rejects.toThrow(
      /config\.json.*auto\.adapters\.profile\.keyEnv/,
    );
  },
);
