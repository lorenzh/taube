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
import { publishedNextHead, publishTag } from "../.github/scripts/publish-npm";
import { prereleaseVersion } from "../.github/scripts/release-pr";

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

test("publishes prereleases under next without moving latest", () => {
  expect(prereleaseVersion("0.1.10", "42")).toBe("0.1.11-next.42");
  expect(() => prereleaseVersion("0.1.10", "")).toThrow("run number");
  expect(() => prereleaseVersion("0.1.10", "07")).toThrow("run number");
  const pkg = {
    versions: { "0.1.11-next.42": { dist: { integrity: "sha512-next" } } },
    "dist-tags": { latest: "0.1.10" },
  };
  expect(publishTag("0.1.11-next.43", "sha512-next", pkg)).toBe("next");
  expect(publishTag("0.1.11-next.43", "sha512-next", undefined)).toBe("next");
  expect(publishTag("0.1.11-next.42", "sha512-next", pkg)).toBeUndefined();
  expect(() => publishTag("0.1.11-next.42", "sha512-other", pkg)).toThrow(
    "different integrity",
  );
  expect(() => publishTag("0.1.11-rc.1", "sha512-next", pkg)).toThrow(
    "stable or next",
  );
});

test("reads the source commit of the build currently tagged next", async () => {
  const next = "1.2.11-next.42";
  const dist = { integrity: "sha512-test" };
  const versions = {
    "1.2.10": { dist, gitHead: "stable-source" },
    [next]: { dist, gitHead: "next-source" },
  };
  expect(
    await publishedNextHead(async () => ({
      versions,
      "dist-tags": { latest: "1.2.10", next },
    })),
  ).toBe("next-source");
  expect(
    await publishedNextHead(async () => ({
      versions: { [next]: { dist } },
      "dist-tags": { next },
    })),
  ).toBeUndefined();
  expect(
    await publishedNextHead(async () => ({
      versions,
      "dist-tags": { latest: "1.2.10" },
    })),
  ).toBeUndefined();
});
