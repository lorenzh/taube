import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import {
  publishedNextHead,
  publishTag,
  verifyUpload,
} from "../.github/scripts/publish-npm";
import { prereleaseVersion } from "../.github/scripts/release-pr";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

test(
  "the npm package ships the workflow schema and excludes TypeScript test files",
  () => {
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
      expect(pack.files).toContainEqual(
        expect.objectContaining({ path: "schemas/workflow-v1.json" }),
      );
      expect(
        pack.files
          .map(({ path }) => path)
          .filter((path) => path.endsWith(".test.ts")),
      ).toEqual([]);
    } finally {
      rmSync(cache, { force: true, recursive: true });
    }
  },
  scaled(15_000),
);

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

const releaseVersion = "0.1.10";

function runPublish(metadata: (string | null)[]) {
  const root = mkdtempSync(join(tmpdir(), "taube-publish-"));
  try {
    mkdirSync(join(root, "package"));
    writeFileSync(
      join(root, "package", "package.json"),
      JSON.stringify({ name: "@losoft/taube", version: releaseVersion }),
    );
    const tar = Bun.spawnSync(["tar", "-czf", "taube.tgz", "package"], {
      cwd: root,
    });
    expect(tar.exitCode, tar.stderr.toString()).toBe(0);
    const integrity = `sha512-${createHash("sha512")
      .update(readFileSync(join(root, "taube.tgz")))
      .digest("base64")}`;

    const preload = join(root, "mock-registry.ts");
    writeFileSync(
      preload,
      `
      import { mock } from "bun:test";
      import { execFileSync } from "node:child_process";

      const metadata = JSON.parse(process.env.TEST_REGISTRY_METADATA);
      globalThis.fetch = async () => {
        console.log("lookup");
        const integrity = metadata.shift();
        return Response.json({
          versions: integrity == null ? {} : {
            [process.env.EXPECTED_VERSION]: {
              dist: { integrity: integrity === "expected" ? process.env.INTEGRITY : integrity },
            },
          },
          "dist-tags": {},
        });
      };
      const run = execFileSync;
      mock.module("node:child_process", () => ({
        execFileSync(command, args, options) {
          if (command === "tar") return run(command, args, options);
          if (command === "npm" && args[0] === "publish") {
            console.log("publish");
            return;
          }
          throw new Error("Unexpected command: " + command);
        },
      }));
      globalThis.setTimeout = (callback, ms) => {
        console.log("wait " + ms);
        callback();
      };
    `,
    );
    const output = join(root, "github-output");
    writeFileSync(output, "");
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        preload,
        join(import.meta.dir, "../.github/scripts/publish-npm.ts"),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          EXPECTED_VERSION: releaseVersion,
          GITHUB_OUTPUT: output,
          INTEGRITY: integrity,
          TEST_REGISTRY_METADATA: JSON.stringify(metadata),
        },
        timeout: scaled(5_000),
      },
    );
    return {
      exitCode: result.exitCode,
      events: result.stdout.toString().trim().split("\n"),
      error: result.stderr.toString(),
      output: readFileSync(output, "utf8"),
    };
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

test("waits for npm metadata after uploading the tarball once", () => {
  const result = runPublish([null, null, "expected"]);
  expect(result.exitCode, result.error).toBe(0);
  expect(result.events).toEqual([
    "lookup",
    "publish",
    "lookup",
    "wait 2000",
    "lookup",
  ]);
  expect(result.output).toBe(`version=${releaseVersion}\n`);
});

test("confirms the npm upload after 150 seconds of waiting", () => {
  expect(typeof verifyUpload).toBe("function");
  // The initial lookup precedes publication. The next eight miss through 120s.
  const result = runPublish([...Array(9).fill(null), "expected"]);
  expect(result.exitCode, result.error).toBe(0);
  expect(result.events.filter((event) => event.startsWith("wait "))).toEqual([
    "wait 2000",
    "wait 4000",
    "wait 8000",
    "wait 16000",
    ...Array(4).fill("wait 30000"),
  ]);
  expect(result.output).toBe(`version=${releaseVersion}\n`);
});

test("limits the publish job to 15 minutes", () => {
  const workflow = Bun.YAML.parse(
    readFileSync(
      join(import.meta.dir, "../.github/workflows/prepare-patch.yml"),
      "utf8",
    ),
  ) as { jobs: { publish: { "timeout-minutes": number } } };
  expect(workflow.jobs.publish["timeout-minutes"]).toBe(15);
});

test("fails immediately when npm reports different integrity after upload", () => {
  const result = runPublish([null, "sha512-other", "expected"]);
  expect(result.exitCode).toBe(1);
  expect(result.error).toContain(
    `Published @losoft/taube@${releaseVersion} has different integrity`,
  );
  expect(result.events).toEqual(["lookup", "publish", "lookup"]);
  expect(result.output).toBe("");
});

test("fails after exhausting the wait for npm metadata", () => {
  const result = runPublish([]);
  expect(result.exitCode).toBe(1);
  expect(result.error).toContain(
    `npm accepted @losoft/taube@${releaseVersion}, but registry integrity could not be confirmed within the retry window. It is safe to rerun this job.`,
  );
  expect(result.events).toEqual([
    "lookup",
    "publish",
    "lookup",
    "wait 2000",
    "lookup",
    "wait 4000",
    "lookup",
    "wait 8000",
    "lookup",
    "wait 16000",
    "lookup",
    ...Array.from({ length: 9 }, () => ["wait 30000", "lookup"]).flat(),
  ]);
  expect(result.output).toBe("");
});

test("verifies an already-published release on rerun without another upload", () => {
  const result = runPublish(["expected"]);
  expect(result.exitCode, result.error).toBe(0);
  expect(result.events).toEqual([
    "lookup",
    `Verified existing @losoft/taube@${releaseVersion}`,
  ]);
  expect(result.output).toBe(`version=${releaseVersion}\n`);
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
