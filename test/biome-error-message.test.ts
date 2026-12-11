import { expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const root = resolve(import.meta.dir, "..");
const biome = resolve(root, "node_modules/.bin/biome");

// Lints `source` as src/<path> in a scratch project with the real biome.json
// and plugins, and returns the exit code and output.
function lint(path: string, source: string) {
  const dir = mkdtempSync(join(tmpdir(), "taube-biome-"));
  try {
    copyFileSync(resolve(root, "biome.json"), join(dir, "biome.json"));
    cpSync(resolve(root, "biome-plugins"), join(dir, "biome-plugins"), {
      recursive: true,
    });
    mkdirSync(dirname(join(dir, "src", path)), { recursive: true });
    writeFileSync(join(dir, "src", path), source);
    const run = Bun.spawnSync([biome, "lint", "src"], {
      cwd: dir,
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { code: run.exitCode, output: `${run.stdout}${run.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const guard = `const isRecord = (v: unknown): v is { message?: unknown } =>
  typeof v === "object" && v !== null;`;
const variant = `${guard}
export function errorText(e: unknown) {
  return isRecord(e) && typeof e.message === "string" ? e.message : String(e);
}
`;

test("a local errorText with the record variant fails in a file that is not excluded", () => {
  const result = lint("scratch-module.ts", variant);
  expect(result.code).not.toBe(0);
  expect(result.output).toContain("Use errorMessage() from src/shared/");
});

test("the instanceof Error form still fails", () => {
  const result = lint(
    "scratch-module.ts",
    `export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
`,
  );
  expect(result.code).not.toBe(0);
  expect(result.output).toContain("Use errorMessage() from src/shared/");
});

test("the variant passes in src/shared/, where errorMessage lives", () => {
  const result = lint("shared/scratch-module.ts", variant);
  expect(result.output).not.toContain("Use errorMessage()");
});
