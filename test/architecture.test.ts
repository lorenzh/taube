import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const overview = readFileSync(
  resolve(root, "docs/development/architecture.md"),
  "utf8",
);
// File names appear in backticks relative to src/, for example `cli.ts` or
// `shared/errors.ts`.
const named = new Set(
  Array.from(
    overview.matchAll(/`((?:[\w-]+\/)*[\w-]+(?:\.d)?\.(?:ts|json|py))`/g),
    (match) => match[1],
  ),
);
const files = readdirSync(resolve(root, "src"), { recursive: true })
  .map((name) => String(name).split("\\").join("/"))
  .filter((name) => /\.(?:ts|json|py)$/.test(name));

test("the architecture overview names every file of src", () => {
  expect(files.filter((file) => !named.has(file))).toEqual([]);
});

// Biome enforces the 500-line rule of docs/development/code-structure.md for
// TypeScript only, so the Python parts of the mux driver need their own check.
test("every Python file of src stays within 500 non-blank lines", () => {
  const long = files
    .filter((file) => file.endsWith(".py"))
    .map((file) => ({
      file,
      lines: readFileSync(resolve(root, "src", file), "utf8")
        .split("\n")
        .filter((line) => line.trim()).length,
    }))
    .filter((entry) => entry.lines > 500);
  expect(long).toEqual([]);
});

test("the architecture overview names only files that exist", () => {
  const known = new Set([
    ...files,
    ...readdirSync(resolve(root, "test")),
    // Files of the Taube home.
    "ID.json",
    "request-HASH.json",
    ".acpxrc.json",
    "config.json",
    "registry.json",
    "registry-v1.json",
    "cache/npm-bins.json",
    "active.json",
    "update.json",
    "placement.json",
    "host-status.json",
    "repository-sizes.json",
    "NAME.json",
  ]);
  expect([...named].filter((name) => !known.has(name))).toEqual([]);
});
