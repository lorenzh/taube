import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as adapters from "../src/adapter.ts";
import { getInventory } from "../src/auto/inventory.ts";
import { discoverModels } from "../src/model-discovery.ts";
import { targets } from "../src/targets.ts";

const [codex, claude] = targets;
const peer = resolve(import.meta.dir, "../fixtures/model-agent.ts");
const cli = resolve(import.meta.dir, "../src/cli.ts");
let cwd: string;
let bin: string;
let home: string;
let trace: string;
let saved: NodeJS.ProcessEnv;
const node = Bun.which("node") ?? "node";

async function launcher(
  directory: string,
  command: string,
  label: string,
  scenario = "efforts",
) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, command),
    `#!/bin/sh\nexec "$TAUBE_TEST_BUN" "$TAUBE_TEST_PEER" ${label} ${scenario}\n`,
    { mode: 0o755 },
  );
}

function override(scenario: string) {
  return writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        codex: { argv: [process.execPath, peer, "override", scenario] },
      },
    }),
  );
}

async function launches(label: string) {
  return (await readFile(join(trace, label), "utf8"))
    .split("\n")
    .filter((line) => line.startsWith("spawn ")).length;
}

describe.skipIf(process.platform === "win32")(
  "inventory with local test launchers",
  () => {
    beforeEach(async () => {
      cwd = await mkdtemp(join(tmpdir(), "taube-inventory-"));
      bin = join(cwd, "bin");
      home = join(cwd, "home");
      trace = join(cwd, "trace");
      await Promise.all([
        mkdir(trace),
        mkdir(home),
        launcher(bin, codex.launcher, "codex"),
        launcher(bin, claude.launcher, "claude"),
      ]);
      const env = {
        PATH: bin,
        CODEX_PATH: "codex-one",
        LOSOFT_TAUBE_HOME: home,
        TAUBE_TEST_BUN: process.execPath,
        TAUBE_TEST_PEER: peer,
        TAUBE_TEST_MODEL_TRACE: trace,
        TAUBE_TEST_PROBE_MARKER: "inherited",
      };
      saved = Object.fromEntries(
        Object.keys(env).map((key) => [key, process.env[key]]),
      );
      Object.assign(process.env, env);
    });
    afterEach(async () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(cwd, { force: true, recursive: true });
    });

    test("cache hits include exactly 24 hours and expire after that", async () => {
      const start = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(start);
      try {
        const first = await getInventory(codex, cwd);
        expect(first.discovery.efforts["standard-id"]).toEqual(["low"]);
        clock.mockReturnValue(start + 86_400_000);
        expect(await getInventory(codex, cwd)).toEqual(first);
        expect(await launches("codex")).toBe(1);
        clock.mockReturnValue(start + 86_400_001);
        expect(await getInventory(codex, cwd)).toEqual(first);
        expect(await launches("codex")).toBe(2);
      } finally {
        clock.mockRestore();
      }
    });

    test("the cache key varies by target with the same resolved adapter", async () => {
      const adapter = await adapters.resolveAdapter(codex, cwd);
      const resolver = spyOn(adapters, "resolveAdapter").mockResolvedValue(
        adapter,
      );
      try {
        for (const target of [codex, claude, codex, claude])
          expect((await getInventory(target, cwd)).reason).toBeUndefined();
        expect(await launches("codex")).toBe(2);
      } finally {
        resolver.mockRestore();
      }
    });

    test("the cache key varies by launcher arguments alone", async () => {
      const adapter = await adapters.resolveAdapter(codex, cwd);
      const resolver = spyOn(adapters, "resolveAdapter");
      try {
        for (const arg of ["one", "two", "one", "two"]) {
          resolver.mockResolvedValue({ ...adapter, args: [arg] });
          expect((await getInventory(codex, cwd)).reason).toBeUndefined();
        }
        expect(await launches("codex")).toBe(2);
      } finally {
        resolver.mockRestore();
      }
    });

    test("the cache key varies by resolved launcher command alone", async () => {
      const other = join(cwd, "other");
      await launcher(other, codex.launcher, "second");
      for (const path of [bin, other, bin, other]) {
        process.env.PATH = path;
        expect((await getInventory(codex, cwd)).reason).toBeUndefined();
      }
      expect(await launches("codex")).toBe(1);
      expect(await launches("second")).toBe(1);
    });

    test("the cache key varies by effective CODEX_PATH alone", async () => {
      await launcher(bin, "codex", "unused");
      delete process.env.CODEX_PATH;
      await getInventory(codex, cwd);
      for (const path of [join(bin, "codex"), "custom", join(bin, "codex")]) {
        process.env.CODEX_PATH = path;
        expect((await getInventory(codex, cwd)).reason).toBeUndefined();
      }
      expect(await launches("codex")).toBe(2);
    });

    test("surfaces refreshes the inventory consumed by the next lookup", async () => {
      await getInventory(codex, cwd);
      await launcher(bin, codex.launcher, "updated", "legacy");
      const refresh = Bun.spawn(
        [node, cli, "surfaces", "codex", "--models", "--efforts", "--cwd", cwd],
        { env: { ...process.env }, stdout: "pipe" },
      );
      expect(await refresh.exited).toBe(0);
      const result = await getInventory(codex, cwd);
      expect(result.discovery.efforts).toEqual({
        "legacy-id": [],
        "other-id": [],
      });
      expect(
        JSON.parse(await new Response(refresh.stdout).text()).targets[0]
          .efforts,
      ).toEqual(result.discovery.efforts);
      expect(await launches("updated")).toBe(1);
    });

    test("a local override is probed on every lookup and never cached", async () => {
      await override("efforts");
      for (let i = 0; i < 2; i++)
        expect((await getInventory(codex, cwd)).reason).toBeUndefined();
      expect(await launches("override")).toBe(2);
      expect(await readdir(home)).toEqual([]);
    });

    test.each([
      "failing override",
      "different PATH launcher",
      "missing launcher",
      "failed refresh",
    ])(
      "%s evicts every key for that target and preserves other targets",
      async (failure) => {
        const locations = [join(cwd, "second-install"), bin];
        await launcher(locations[0], codex.launcher, "second");
        for (const location of locations) {
          process.env.PATH = [location, bin].join(delimiter);
          for (const path of ["codex-one", "codex-two"]) {
            process.env.CODEX_PATH = path;
            for (const target of [codex, claude])
              expect((await getInventory(target, cwd)).reason).toBeUndefined();
          }
        }
        const other = join(cwd, "other");
        if (failure === "failing override") await override("effort-failure");
        if (failure === "different PATH launcher") {
          await launcher(other, codex.launcher, "failing", "effort-failure");
          process.env.PATH = other;
        }
        if (failure === "missing launcher") process.env.PATH = other;
        if (failure === "failed refresh")
          await launcher(bin, codex.launcher, "failing", "effort-failure");
        const failed = await getInventory(codex, cwd, {
          refresh: failure === "failed refresh",
        });
        expect(failed.reason).toBe("inventory_unavailable");
        if (failure !== "missing launcher")
          expect(failed.discovery.efforts["fast[effort=high]"]).toBeNull();

        await rm(join(cwd, ".acpxrc.json"), { force: true });
        for (const location of locations) {
          await launcher(location, codex.launcher, "recovered", "legacy");
          process.env.PATH = [location, bin].join(delimiter);
          for (const path of ["codex-one", "codex-two"]) {
            process.env.CODEX_PATH = path;
            expect((await getInventory(codex, cwd)).discovery.modelIds).toEqual(
              ["legacy-id", "other-id"],
            );
            expect((await getInventory(claude, cwd)).reason).toBeUndefined();
          }
        }
        expect(await launches("recovered")).toBe(4);
        expect(await launches("claude")).toBe(2);
      },
    );

    test("aborting a probe reaps the adapter and omits the named environment variable", async () => {
      await override("stall");
      const controller = new AbortController();
      const pending = getInventory(codex, cwd, {
        signal: controller.signal,
        removeEnv: "TAUBE_TEST_PROBE_MARKER",
      });
      let log = "";
      try {
        for (let i = 0; i < 200 && !log.includes("waiting "); i++) {
          await delay(10);
          log = await readFile(join(trace, "override"), "utf8").catch(() => "");
        }
      } finally {
        controller.abort();
      }
      expect((await pending).reason).toBe("inventory_unavailable");
      expect(log).toContain("marker=absent");
      expect(process.env.TAUBE_TEST_PROBE_MARKER).toBe("inherited");
      const pid = Number(log.match(/waiting (\d+)/)?.[1]);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      expect(await readdir(home)).toEqual([]);
    });

    test("stalled model and effort probes enforce their respective target deadlines", async () => {
      await override("stall");
      const start = performance.now();
      async function timed<T>(probe: Promise<T>) {
        const result = await probe;
        return { result, seconds: (performance.now() - start) / 1000 };
      }
      const [models, inventory] = await Promise.all([
        timed(discoverModels(codex, cwd)),
        timed(getInventory(codex, cwd)),
      ]);
      expect(models.result.modelError).toContain("15 seconds");
      expect(models.seconds).toBeGreaterThanOrEqual(14.9);
      expect(models.seconds).toBeLessThan(20);
      expect(inventory.result.discovery.effortError).toContain("60 seconds");
      expect(inventory.seconds).toBeGreaterThanOrEqual(59.9);
      expect(inventory.seconds).toBeLessThan(65);
      expect(await readdir(home)).toEqual([]);
    }, 70_000);
  },
);
