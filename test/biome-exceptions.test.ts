import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type BiomeConfig,
  byDesign,
  exceptionProblems,
} from "./fixtures/biome-exceptions.ts";

const root = resolve(import.meta.dir, "..");
const config: BiomeConfig = JSON.parse(
  readFileSync(resolve(root, "biome.json"), "utf8"),
);
const baseline = readFileSync(
  resolve(root, "test/fixtures/biome-exceptions.txt"),
  "utf8",
);
const everywhere: (path: string) => boolean = () => true;

function problems(changed: BiomeConfig, text = baseline, exists = everywhere) {
  return exceptionProblems(changed, text, exists);
}

function pluginIncludes(name: string, source: BiomeConfig = config) {
  const plugin = source.plugins?.find((entry) => entry.path.endsWith(name));
  if (!plugin?.includes) throw new Error(`no plugin ${name} in biome.json`);
  return plugin.includes;
}

function copy() {
  return structuredClone(config);
}

const pluginRules = ["no-terminal-write", "no-inline-error-message"];
const fresh = "src/not-yet-excepted.ts";

// Samples come from the current baseline, so the tests keep working when a
// cleanup removes the entries they used. A missing sample fails loudly
// instead of letting a test do nothing.
function baselineLines() {
  return baseline.trimEnd().split("\n");
}

function pluginSample() {
  const line = baselineLines().find((entry) =>
    pluginRules.includes(entry.split("\t")[0]),
  );
  if (!line)
    throw new Error("the baseline holds no plugin exclusion to sample");
  const [rule, path] = line.split("\t");
  return { rule, path, line };
}

function offSample() {
  const line = baselineLines().find(
    (entry) => !pluginRules.includes(entry.split("\t")[0]),
  );
  if (!line) throw new Error("the baseline holds no off override to sample");
  const [rule, path] = line.split("\t");
  return { rule, path, line };
}

function removePluginExclusion(
  changed: BiomeConfig,
  sample: { rule: string; path: string },
) {
  const list = pluginIncludes(`${sample.rule}.grit`, changed);
  const index = list.indexOf(`!${sample.path}`);
  expect(
    index,
    `${sample.rule} excludes ${sample.path}`,
  ).toBeGreaterThanOrEqual(0);
  list.splice(index, 1);
}

function offOverrideOf(
  changed: BiomeConfig,
  sample: { rule: string; path: string },
) {
  const found = changed.overrides?.find(
    (entry) =>
      entry.includes?.includes(sample.path) &&
      JSON.stringify(entry.linter).includes(`"${sample.rule}":"off"`),
  );
  expect(
    found,
    `an override switches ${sample.rule} off for ${sample.path}`,
  ).toBeDefined();
  return found as NonNullable<typeof found>;
}

test("biome.json and the baseline agree and every baseline path exists", () => {
  const exists = (path: string) => existsSync(resolve(root, path));
  expect(problems(config, baseline, exists)).toEqual([]);
});

test("the baseline holds literal paths, one rule and path per line", () => {
  expect(baseline.endsWith("\n")).toBe(true);
  for (const line of baseline.trimEnd().split("\n")) {
    expect(line).toMatch(/^[\w-]+\t[^\t*]+$/);
  }
});

test("the by-design pairs stay out of the baseline", () => {
  const lines = new Set(baseline.trimEnd().split("\n"));
  for (const pair of byDesign) expect(lines.has(pair)).toBe(false);
});

test("a file added to a plugin exclusion list fails, naming rule and file", () => {
  const changed = copy();
  pluginIncludes("no-terminal-write.grit", changed).push(`!${fresh}`);
  const found = problems(changed);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("no-terminal-write");
  expect(found[0]).toContain(fresh);
  expect(found[0]).toContain("Change the code instead of excepting it");
});

test("a file added to the error message exclusion list fails", () => {
  const changed = copy();
  pluginIncludes("no-inline-error-message.grit", changed).push(
    "!src/new-module.ts",
  );
  const found = problems(changed);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("no-inline-error-message");
  expect(found[0]).toContain("src/new-module.ts");
});

test("a file added to an off override fails, naming rule and file", () => {
  const changed = copy();
  const sample = offSample();
  offOverrideOf(changed, sample).includes?.push(fresh);
  const found = problems(changed);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain(sample.rule);
  expect(found[0]).toContain(fresh);
});

test("a new off override fails for every file it lists", () => {
  const changed = copy();
  changed.overrides?.push({
    includes: ["src/one.ts", "src/two.ts"],
    linter: { rules: { suspicious: { noDebugger: "off" } } },
  });
  const found = problems(changed);
  expect(found).toHaveLength(2);
  expect(found.join("\n")).toContain("noDebugger");
  expect(found.join("\n")).toContain("src/one.ts");
  expect(found.join("\n")).toContain("src/two.ts");
});

test("an off override with a level object or a glob fails", () => {
  const changed = copy();
  changed.overrides?.push({
    includes: ["src/**"],
    linter: { rules: { style: { noParameterAssign: { level: "off" } } } },
  });
  expect(problems(changed).join("\n")).toContain("noParameterAssign");
});

test("a new by-design looking glob is not a by-design exception", () => {
  const changed = copy();
  pluginIncludes("no-terminal-write.grit", changed).push("!src/other/**");
  expect(problems(changed).join("\n")).toContain("src/other/**");
});

test("removing an entry together with its baseline line passes", () => {
  const changed = copy();
  const sample = pluginSample();
  removePluginExclusion(changed, sample);
  const kept = baselineLines().filter((line) => line !== sample.line);
  expect(kept).toHaveLength(baselineLines().length - 1);
  expect(problems(changed, `${kept.join("\n")}\n`)).toEqual([]);
});

test("removing an off override include together with its baseline line passes", () => {
  const changed = copy();
  const sample = offSample();
  const override = offOverrideOf(changed, sample);
  override.includes = override.includes?.filter((path) => path !== sample.path);
  const kept = baselineLines().filter((line) => line !== sample.line);
  expect(problems(changed, `${kept.join("\n")}\n`)).toEqual([]);
});

test("removing an entry without its baseline line fails", () => {
  const changed = copy();
  const sample = pluginSample();
  removePluginExclusion(changed, sample);
  const found = problems(changed);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain(sample.rule);
  expect(found[0]).toContain(sample.path);
  expect(found[0]).toContain("same pull request");
});

test("a sample that is not in biome.json fails loudly", () => {
  const changed = copy();
  const sample = pluginSample();
  removePluginExclusion(changed, sample);
  expect(() => removePluginExclusion(changed, sample)).toThrow();
});

test("a baseline line with a glob fails", () => {
  const found = problems(config, `${baseline}noConsole\tsrc/*.ts\n`);
  expect(found.join("\n")).toContain("holds a glob");
});

test("a baseline path that no longer exists fails", () => {
  const sample = pluginSample();
  const gone = (path: string) => path !== sample.path;
  const found = problems(config, baseline, gone);
  expect(found.length).toBeGreaterThan(0);
  expect(found.join("\n")).toContain(sample.path);
  expect(found.join("\n")).toContain("no longer exists");
});

test("an unsorted or repeated baseline fails", () => {
  const lines = baseline.trimEnd().split("\n");
  const swapped = [lines[1], lines[0], ...lines.slice(2)].join("\n");
  expect(problems(config, `${swapped}\n`).join("\n")).toContain("not sorted");
  expect(problems(config, `${baseline}${lines[0]}\n`).join("\n")).toContain(
    "twice",
  );
});
