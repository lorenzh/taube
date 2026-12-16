import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { platformKey } from "../../src/registry.ts";
import {
  compactAdapter,
  type HostAdapter,
  readHostAdapter,
} from "../../src/targets/availability.ts";
import legacy from "../fixtures/host-info-v1.json" with { type: "json" };
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

const guard = resolve(import.meta.dir, "../fixtures/inspect-guard.cjs");
const cli = resolve(import.meta.dir, "../../dist/cli.js");
const node = Bun.which("node") ?? "node";

function guarded(dir: string, registry: string | undefined, ...args: string[]) {
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    PATH: dir,
    LOSOFT_TAUBE_HOME: join(dir, "missing", "home"),
    TAUBE_REGISTRY_FILE: registry,
    TAUBE_OFFLINE: undefined,
  };
  return Bun.spawnSync([node, "--require", guard, ...args], { cwd: dir, env });
}

test("inspection guard stops network, package runs, adapter starts and filesystem changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "taube-controls-"));
  try {
    for (const [operation, code] of [
      ["network", 'fetch("https://registry.invalid/")'],
      ["package", 'require("node:child_process").execFile("npm")'],
      ["start", 'require("node:child_process").spawn("pi-acp")'],
      ["mutation", 'require("node:fs/promises").mkdir("home")'],
      ["mutation", 'require("node:fs").openSync("lock","wx")'],
    ]) {
      const result = guarded(dir, undefined, "-e", code);
      expect(result.exitCode, result.stderr.toString()).toBe(91);
      expect(result.stderr.toString()).toContain(
        `Forbidden during inspection: ${operation}`,
      );
    }
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function checkInspection(
  dir: string,
  registry: string | undefined,
  runnable: boolean,
) {
  const availability = runnable ? "npx" : "install-required";
  const source = runnable ? "npx" : "unavailable";
  const common = {
    id: "pi-acp",
    available: runnable,
    availability,
    installedOnlyEligible: false,
  };
  for (const command of ["surfaces", "host-info", "_inspect-host-v1"]) {
    const result = guarded(dir, registry, cli, command);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const data = JSON.parse(result.stdout.toString());
    if (command === "surfaces") {
      const pi = data.targets.find((t: { id: string }) => t.id === common.id);
      expect(pi).toMatchObject({
        ...common,
        launcher: { source },
        detectedFrom: { command: "pi" },
      });
      expect(pi).not.toHaveProperty("launcherSource");
      if (runnable)
        expect(pi.launcher.command).toBe(registry ? "npm" : "pi-acp");
    } else {
      expect(data.protocolVersion).toBe(1);
      expect(data.status.freeDiskBytes).toBeGreaterThanOrEqual(0);
      expect(
        data.status.adapters.find((a: HostAdapter) => a.id === common.id),
      ).toMatchObject({
        ...common,
        launcherSource: source,
        authenticated: null,
      });
    }
  }
}

test.skipIf(process.platform === "win32")(
  "cold surfaces and both receiver entry points inspect the same routes without side effects",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "taube-inspect-"));
    try {
      const file = join(dir, "registry.json");
      await writeFile(
        file,
        JSON.stringify({
          version: "1.0.0",
          agents: [
            {
              id: "pi-acp",
              name: "fixture",
              description: "missing bin metadata",
              version: "9.9.9",
              distribution: { npx: { package: "private-bridge@9.9.9" } },
            },
          ],
        }),
      );
      await writeFile(join(dir, "pi"), "", { mode: 0o755 });
      for (const registry of [undefined, file]) {
        for (const runnable of [true, false]) {
          if (runnable) await writeFile(join(dir, "npm"), "", { mode: 0o755 });
          else await rm(join(dir, "npm"));
          checkInspection(dir, registry, runnable);
          expect(await readdir(dir)).not.toContain("missing");
        }
      }
      await mkdir(join(dir, "missing", "home"), { recursive: true });
      await writeFile(
        join(dir, "missing", "home", "config.json"),
        JSON.stringify({ agents: { lab: { argv: [process.execPath] } } }),
      );
      for (const command of ["surfaces", "host-info", "_inspect-host-v1"]) {
        const result = guarded(dir, file, cli, command);
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(result.stdout.toString()).toContain('"lab"');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "host install fixes require an applicable registry route",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "taube-host-install-"));
    const registry = join(dir, "registry.json");
    const binary = {
      binary: {
        [platformKey()]: {
          cmd: "pi-acp",
          archive: "https://example.invalid/fixture.tar.gz",
        },
      },
    };
    const cases = [
      {
        distribution: binary,
        expected: {
          argv: ["taube", "install", "pi-acp", "binary"],
          runOn: "host",
        },
      },
      {
        distribution: { binary: { unsupported: binary.binary[platformKey()] } },
        expected: null,
      },
      { distribution: { uvx: { package: "pi-acp==9.9.9" } }, expected: null },
      { distribution: binary, broken: true, expected: null },
    ];
    try {
      await writeFile(join(dir, "pi"), "", { mode: 0o755 });
      for (const { distribution, broken, expected } of cases) {
        await writeFile(
          registry,
          JSON.stringify({
            version: "1.0.0",
            agents: [
              {
                id: "pi-acp",
                name: "fixture",
                description: "install evidence",
                version: "9.9.9",
                distribution,
              },
            ],
          }),
        );
        if (broken)
          await writeFile(
            join(dir, ".acpxrc.json"),
            JSON.stringify({
              agents: { "pi-acp": { argv: [join(dir, "missing-launcher")] } },
            }),
          );
        const result = guarded(dir, registry, cli, "host-info");
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const adapters = JSON.parse(result.stdout.toString()).status.adapters;
        const adapter = adapters.find((a: HostAdapter) => a.id === "pi-acp");
        expect(adapter).toMatchObject({
          launcherSource: "unavailable",
          errorCode: "adapter_missing",
          fix: expected,
        });
        if (broken) expect(adapter.launchError).toContain("missing-launcher");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("protocol 1 preserves legacy observations and does not infer provenance or eligibility", () => {
  for (const entry of legacy.status.adapters) {
    expect(readHostAdapter(entry)).toEqual(entry);
  }
  const compact = compactAdapter({
    id: "pi-acp",
    launcher: { source: "npx" },
    installedOnlyEligible: false,
    authenticated: false,
    checkedAt: null,
  });
  const { id, available, authenticated } = compact;
  expect({ id, available, authenticated }).toEqual(legacy.status.adapters[2]);
  expect(readHostAdapter(compact)).toEqual(compact);
  for (const change of [
    { available: false },
    { installedOnlyEligible: true },
    { launcherSource: undefined },
    { availability: "installed" as const },
  ]) {
    const read = readHostAdapter({ ...compact, ...change });
    expect(read.launchError).toContain("Refresh host-info");
    expect(read.launcherSource).toBeUndefined();
    expect(read.installedOnlyEligible).toBeUndefined();
  }
});
