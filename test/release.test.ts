import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizePayload } from "../.github/scripts/normalize-payload";
import { publishTag } from "../.github/scripts/publish-npm";

test("the npm package excludes TypeScript test files", () => {
  const cache = mkdtempSync(join(tmpdir(), "taube-npm-pack-"));
  try {
    const result = Bun.spawnSync(
      [
        "npm",
        "pack",
        "--dry-run",
        "--ignore-scripts",
        "--json",
        "--offline",
        "--cache",
        cache,
      ],
      { cwd: join(import.meta.dir, "..") },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const [pack]: { files: { path: string }[] }[] = JSON.parse(
      result.stdout.toString(),
    );
    expect(
      pack.files
        .map(({ path }) => path)
        .filter((path) => path.endsWith(".test.ts")),
    ).toEqual([]);
  } finally {
    rmSync(cache, { force: true, recursive: true });
  }
}, 15_000);

test("normalizes version churn and dev metadata while preserving consumer files", () => {
  const root = mkdtempSync(join(tmpdir(), "taube-payload-"));
  const manifest = "plugins/taube/.codex-plugin/plugin.json";
  const catalog = ".agents/plugins/marketplace.json";
  const nestedReadme = "plugins/taube/README.md";
  const put = (path: string, contents: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  };
  const get = (path: string) => readFileSync(join(root, path), "utf8");
  try {
    put(
      "package.json",
      JSON.stringify({
        name: "@losoft/taube",
        version: "0.1.2",
        files: ["dist"],
        packageManager: "bun",
        scripts: { check: "lint", install: "install-assets" },
        devDependencies: { lint: "1" },
        dependencies: { "@agentclientprotocol/sdk": "1.9.0" },
      }),
    );
    put(
      manifest,
      '{"version":"0.1.2","name":"taube","nested":{"version":"1"}}',
    );
    put(catalog, '{"version":"catalog"}');
    put("README.md", "root");
    put(nestedReadme, "plugin");
    put("dist/cli.js", "compiled");
    normalizePayload(root);
    expect(JSON.parse(get("package.json"))).toEqual({
      name: "@losoft/taube",
      scripts: { install: "install-assets" },
      dependencies: { "@agentclientprotocol/sdk": "1.9.0" },
    });
    expect(JSON.parse(get(manifest))).toEqual({
      name: "taube",
      nested: { version: "1" },
    });
    expect(get(catalog)).toBe('{"version":"catalog"}');
    expect(() => get("README.md")).toThrow();
    expect(get(nestedReadme)).toBe("plugin");
    expect(get("dist/cli.js")).toBe("compiled");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifies retries and preserves latest when backfilling an older version", () => {
  const pkg = {
    versions: { "0.1.10": { dist: { integrity: "sha512-release" } } },
    "dist-tags": { latest: "0.1.10" },
  };
  expect(publishTag("0.1.10", "sha512-release", undefined)).toBe("latest");
  expect(publishTag("0.1.10", "sha512-release", pkg)).toBeUndefined();
  expect(() => publishTag("0.1.10", "sha512-other", pkg)).toThrow(
    "different integrity",
  );
  expect(publishTag("0.1.9", "sha512-other", pkg)).toBe("backfill");
  expect(publishTag("0.2.0", "sha512-other", pkg)).toBe("latest");
});
