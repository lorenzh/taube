import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { patchVersion } from "../scripts/version";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const script = resolve(import.meta.dir, "../scripts/version.ts");
const manifests = ["codex", "claude", "grok"].map(
  (host) => `plugins/taube/.${host}-plugin/plugin.json`,
);

function withRepo(check: (repo: string) => void) {
  const repo = mkdtempSync(join(tmpdir(), "taube-version-"));
  try {
    for (const path of ["package.json", ...manifests]) {
      put(repo, path, '{"version":"1.2.0"}\n');
    }
    check(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function put(repo: string, path: string, text: string) {
  const file = join(repo, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function run(repo: string, mode: string, base = "1.2.9") {
  return Bun.spawnSync([process.execPath, script, mode, base], { cwd: repo });
}

test("increments the patch of a strict stable version", () => {
  expect(patchVersion("0.0.0")).toBe("0.0.1");
  expect(patchVersion("12.34.9007199254740993")).toBe("12.34.9007199254740994");
  for (const value of ["v1.2.3", "1.02.3", "1.2", "1.2.3-beta", "1.2.3\n"]) {
    expect(() => patchVersion(value)).toThrow("Expected X.Y.Z");
  }
});

test("write and check cover the package and all native manifests", () => {
  withRepo((repo) => {
    const newHost = "plugins/other/nested/.future-plugin/plugin.json";
    const catalog = "plugins/other/nested/.future-plugin/marketplace.json";
    const source =
      '{\r\n\t"nested": {"version":"internal", "text":"}", "list":[1]},\r\n\t"version" : "1.1.0"\r\n}';
    put(repo, newHost, source);
    put(repo, catalog, '{"version":"0.1.0"}');
    const before = run(repo, "check");
    expect(before.exitCode).toBe(1);
    expect(before.stderr.toString()).toContain(
      `${newHost}: expected 1.2.10, found 1.1.0`,
    );
    expect(readFileSync(join(repo, newHost), "utf8")).toBe(source);

    const write = run(repo, "write");
    expect(write.stderr.toString()).toBe("");
    expect(write.exitCode).toBe(0);
    expect(write.stdout.toString()).toBe("1.2.10\n");
    const updated = source.replace('"1.1.0"', '"1.2.10"');
    expect(readFileSync(join(repo, newHost), "utf8")).toBe(updated);
    expect(readFileSync(join(repo, catalog), "utf8")).toBe(
      '{"version":"0.1.0"}',
    );
    for (const path of ["package.json", ...manifests]) {
      expect(readFileSync(join(repo, path), "utf8")).toBe(
        '{"version":"1.2.10"}\n',
      );
    }

    expect(run(repo, "check").exitCode).toBe(0);
    expect(run(repo, "write").exitCode).toBe(0);
    expect(readFileSync(join(repo, newHost), "utf8")).toBe(updated);
  });
});

test("write detects version and format errors before updating any file", () => {
  withRepo((repo) => {
    const path = manifests[2];
    for (const [source, error] of [
      ['{"version":"1.3.0"}', "newer than expected version"],
      ['{"version":"invalid"}', "Expected X.Y.Z"],
      [
        '{"version":"1.2.0","version":"1.2.9"}',
        "exactly one top-level version",
      ],
      ['{"version":1}', "exactly one top-level version"],
      ['{"nested":{"version":"1.2.0"}}', "exactly one top-level version"],
    ]) {
      put(repo, path, source);
      const result = run(repo, "write");
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(path);
      expect(result.stderr.toString()).toContain(error);
      expect(readFileSync(join(repo, "package.json"), "utf8")).toBe(
        '{"version":"1.2.0"}\n',
      );
    }
  });
});

test("write requires all Taube manifests to be regular files", () => {
  withRepo((repo) => {
    const path = join(repo, manifests[0]);
    rmSync(path);
    const missing = run(repo, "write");
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain(
      `Missing required manifest ${manifests[0]}`,
    );

    symlinkSync(join(repo, "package.json"), path);
    const linked = run(repo, "write");
    expect(linked.exitCode).toBe(1);
    expect(linked.stderr.toString()).toContain(
      `${manifests[0]}: Expected a regular file`,
    );
    expect(readFileSync(join(repo, "package.json"), "utf8")).toBe(
      '{"version":"1.2.0"}\n',
    );
  });
});
