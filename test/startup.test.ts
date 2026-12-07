import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import manifest from "../package.json";
import { unpackCli } from "./fixtures/packed-cli.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const root = resolve(import.meta.dir, "..");

function checkStaticImports(entry: string) {
  const parser = new Bun.Transpiler({ loader: "js" });
  const seen = new Set<string>();
  function visit(file: string) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const { kind, path } of parser.scanImports(
      readFileSync(file, "utf8").replace(/^#![^\n]*/, ""),
    )) {
      if (kind !== "import-statement" && kind !== "require-call") continue;
      if (/^(?:@agentclientprotocol\/sdk|zod)(?:\/|$)/.test(path))
        throw new Error(`${file} loads ${path}`);
      if (path.startsWith(".")) visit(resolve(dirname(file), path));
    }
  }
  visit(entry);
}

test("built bin static imports exclude ACP and Zod", () => {
  checkStaticImports(join(root, manifest.bin.taube));
});

test("import check follows nested re-exports and ignores dynamic imports", () => {
  const dir = mkdtempSync(join(tmpdir(), "taube-imports-"));
  try {
    const entry = join(dir, "entry.js");
    writeFileSync(entry, 'import "./a.js"; import("zod");');
    writeFileSync(join(dir, "a.js"), 'export * from "./b.js";');
    const nested = join(dir, "b.js");
    writeFileSync(nested, 'import "./a.js";');
    checkStaticImports(entry);
    for (const pkg of ["@agentclientprotocol/sdk", "zod/v4"]) {
      writeFileSync(nested, `import "${pkg}";`);
      expect(() => checkStaticImports(entry)).toThrow(`${nested} loads ${pkg}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "packed bin runs the startup protocol without adapter dependencies",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "taube-pack-"));
    try {
      const bin = await unpackCli(dir);
      const version = Bun.spawnSync(
        process.platform === "win32"
          ? ["node", bin, "--version"]
          : [bin, "--version"],
      );
      expect(version.stdout.toString().trim()).toBe(manifest.version);
      expect(version.exitCode).toBe(0);

      const inspected = Bun.spawnSync(
        [
          "node",
          bin,
          "config",
          "list",
          "--effective",
          "--target",
          "codex",
          "--output",
          "json",
        ],
        { env: { ...process.env, LOSOFT_TAUBE_HOME: dir } },
      );
      expect(inspected.exitCode, inspected.stderr.toString()).toBe(0);
      expect(
        JSON.parse(inspected.stdout.toString()).sources.permissionMode,
      ).toBe("builtin");

      const measurement = Bun.spawnSync(
        [process.execPath, "scripts/measure-startup.ts", bin],
        { cwd: root },
      );
      expect(measurement.exitCode, measurement.stderr.toString()).toBe(0);
      const [host, ...rows] = measurement.stdout
        .toString()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(host.entry).toBe(bin);
      expect(rows).toHaveLength(6);
      for (const records of [0, 100]) {
        for (const command of ["--version", "--print-home", "sessions list"]) {
          const row = rows.find(
            (row) => row.records === records && row.command === command,
          );
          expect(row.firstMs).toBeGreaterThan(0);
          expect(row.warmMs).toHaveLength(7);
          expect(row.medianWarmMs).toBeGreaterThan(0);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  scaled(180_000),
);
