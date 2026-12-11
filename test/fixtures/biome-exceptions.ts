// Reads the legacy exception lists out of biome.json and compares them with the
// committed baseline, test/fixtures/biome-exceptions.txt. The lists only shrink
// (docs/development/code-structure.md#existing-code), so any difference in
// either direction is a problem the test reports.
import { basename } from "node:path";

type Rules = Record<string, Record<string, unknown>>;
export type BiomeConfig = {
  overrides?: { includes?: string[]; linter?: { rules?: Rules } }[];
  plugins?: { path: string; includes?: string[] }[];
};

// Pairs `rule<TAB>glob` that are exceptions by design, not legacy. They are
// not in the baseline and their globs are never checked for existence.
export const byDesign: ReadonlySet<string> = new Set([
  // Command modules write to the terminal.
  "noConsole\tsrc/cli.ts",
  "noConsole\tsrc/taube-test-acp.ts",
  "noConsole\tsrc/*-cli.ts",
  "noConsole\tsrc/commands/**",
  "no-terminal-write\tsrc/cli.ts",
  "no-terminal-write\tsrc/taube-test-acp.ts",
  "no-terminal-write\tsrc/*-cli.ts",
  "no-terminal-write\tsrc/commands/**",
  // src/shared/ defines errorMessage.
  "no-inline-error-message\tsrc/shared/**",
]);

function isOff(setting: unknown) {
  if (setting === "off") return true;
  return (
    typeof setting === "object" &&
    setting !== null &&
    (setting as { level?: unknown }).level === "off"
  );
}

// The names of the rules an override switches off.
function offRules(rules: Rules | undefined) {
  return Object.values(rules ?? {}).flatMap((group) =>
    Object.entries(group)
      .filter(([, setting]) => isOff(setting))
      .map(([rule]) => rule),
  );
}

function offOverrides(config: BiomeConfig) {
  return (config.overrides ?? []).flatMap((override) =>
    offRules(override.linter?.rules).flatMap((rule) =>
      (override.includes ?? []).map((path) => `${rule}\t${path}`),
    ),
  );
}

function pluginExclusions(config: BiomeConfig) {
  const lines: string[] = [];
  for (const plugin of config.plugins ?? []) {
    const rule = basename(plugin.path, ".grit");
    for (const include of plugin.includes ?? []) {
      if (include.startsWith("!")) lines.push(`${rule}\t${include.slice(1)}`);
    }
  }
  return lines;
}

/** Bytewise sort, the order of the baseline file. */
export function bytewiseSort(lines: Iterable<string>) {
  return [...lines].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
}

/** The legacy entries of a biome.json: `rule<TAB>path`, sorted, without duplicates. */
export function legacyEntries(config: BiomeConfig) {
  const all = [...offOverrides(config), ...pluginExclusions(config)];
  return bytewiseSort(new Set(all.filter((line) => !byDesign.has(line))));
}

function describe(line: string) {
  const [rule, path] = line.split("\t");
  return { rule, path };
}

function formatProblems(baseline: string[]) {
  const problems: string[] = [];
  for (const line of baseline) {
    if (line.split("\t").length !== 2) {
      problems.push(
        `Baseline line ${JSON.stringify(line)} is not "rule<TAB>path".`,
      );
    } else if (line.includes("*")) {
      problems.push(
        `Baseline line ${JSON.stringify(line)} holds a glob; list literal paths only.`,
      );
    }
  }
  if (new Set(baseline).size !== baseline.length) {
    problems.push("The baseline lists a line twice.");
  }
  if (baseline.join("\n") !== bytewiseSort(baseline).join("\n")) {
    problems.push("The baseline is not sorted bytewise.");
  }
  return problems;
}

/**
 * Compares biome.json with the baseline text and returns one message per
 * problem; an empty list means they agree. `exists` tells whether a literal
 * path is still in the repository.
 */
export function exceptionProblems(
  config: BiomeConfig,
  baselineText: string,
  exists: (path: string) => boolean,
) {
  const baseline =
    baselineText === "" ? [] : baselineText.replace(/\n$/, "").split("\n");
  const problems = formatProblems(baseline);
  const legacy = new Set(legacyEntries(config));
  const known = new Set(baseline);
  for (const line of legacy) {
    if (known.has(line)) continue;
    const { rule, path } = describe(line);
    problems.push(
      `Rule ${rule} is excepted for ${path} in biome.json, and the baseline does not allow it. Change the code instead of excepting it (docs/development/code-structure.md#existing-code).`,
    );
  }
  for (const line of baseline) {
    const { rule, path } = describe(line);
    if (!legacy.has(line)) {
      problems.push(
        `The baseline lists rule ${rule} for ${path}, but biome.json no longer excepts it. Remove the line from test/fixtures/biome-exceptions.txt in the same pull request.`,
      );
    } else if (!line.includes("*") && !exists(path)) {
      problems.push(
        `The baseline lists rule ${rule} for ${path}, which no longer exists. Remove the exception from biome.json and the line from test/fixtures/biome-exceptions.txt.`,
      );
    }
  }
  return problems;
}
