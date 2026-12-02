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
import { filterRungs } from "../src/auto/select.ts";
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
        HOME: cwd,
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
        expect(failed.reason).toBe(
          failure === "missing launcher" ? "inventory_unavailable" : undefined,
        );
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

    const models = ["standard-id", "fast[effort=high]", "basic"];
    const ladder = models.map((model, i) => ({
      target: codex.id,
      id: model,
      model,
      effort: ["low", "high", null][i],
    }));
    // Keep the existing peer's changing selector IDs and asynchronous updates.
    async function failSwitch(model: string, action: string) {
      const fixture = await readFile(peer, "utf8");
      const source = fixture
        .replace(
          'scenario === "effort-failure" && params.value === fast.value',
          `params.value === ${JSON.stringify(model)}`,
        )
        .replace(
          'send(id, { error: { code: -32602, message: "Failed model switch" } });',
          action,
        );
      process.env.TAUBE_TEST_PEER = join(cwd, "peer.ts");
      await writeFile(process.env.TAUBE_TEST_PEER, source);
    }

    for (const [label, action] of [
      ["error", 'send(id, {error:{code:-32602,message:"failed"}})'],
      ["non-array snapshot", "send(id, {result:{configOptions:{}}})"],
      ["missing selector", "send(id, {result:{configOptions:[]}})"],
      [
        "missing current value",
        "send(id, {result:{configOptions:[{...effortSnapshot(params.value)[0],currentValue:null}]}})",
      ],
      [
        "invalid effort current value",
        "send(id,{result:{configOptions:[effortSnapshot(params.value)[0],{...modern.configOptions[2],currentValue:42}]}})",
      ],
      [
        "wrong model confirmation",
        "send(id,{result:{configOptions:effortSnapshot('a-different-model')}})",
      ],
      [
        "malformed asynchronous snapshot",
        `writeSync(1, JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId,update:{sessionUpdate:"config_option_update",configOptions:{}}}})+"\\n"); send(id,{result:{}})`,
      ],
      [
        "invalid selector choices",
        "send(id, {result:{configOptions:[{...effortSnapshot(params.value)[0],options:false}]}})",
      ],
      [
        "invalid effort ID",
        "send(id, {result:{configOptions:[effortSnapshot(params.value)[0],{...modern.configOptions[2], options:[{value:3}]}]}})",
      ],
    ]) {
      test.each(models)(
        `${label} for %s keeps the other models eligible`,
        async (model) => {
          await failSwitch(model, action);
          const result = await getInventory(codex, cwd);
          expect(result.reason).toBeUndefined();
          expect(
            filterRungs(ladder, {}, {}, { codex: result }).map(
              (r) => r.reasons,
            ),
          ).toEqual(
            models.map((id) => (id === model ? ["effort_unknown"] : [])),
          );
          expect(result.discovery.efforts).toEqual({
            "standard-id": ["low"],
            "fast[effort=high]": ["high"],
            basic: [],
            [model]: null,
          });
          expect(
            (await readFile(join(trace, "codex"), "utf8")).match(
              /session\/set_config_option/g,
            ),
          ).toHaveLength(3);
        },
      );
    }

    test.each([
      ["malformed effort selector", 'configOptions[1].type = "unsupported"'],
      [
        "unlisted current model",
        "configOptions[0].options = [standard, effortModels[2]]",
      ],
    ])("renamed selector survives %s", async (_, mutation) => {
      const fixture = await readFile(peer, "utf8");
      const source = fixture.replace(
        "const configOptions = effortSnapshot(params.value);",
        `$&\nif (params.value === fast.value) { ${mutation} }`,
      );
      process.env.TAUBE_TEST_PEER = join(cwd, "peer.ts");
      await writeFile(process.env.TAUBE_TEST_PEER, source);
      const result = await getInventory(codex, cwd);
      expect(result.discovery.efforts).toEqual({
        "standard-id": ["low"],
        "fast[effort=high]": null,
        basic: [],
      });
      expect(
        filterRungs(ladder, {}, {}, { codex: result }).map((r) => r.reasons),
      ).toEqual([[], ["effort_unknown"], []]);
    });

    test.each([
      { models: [] },
      { currentModelId: null },
      { models: { currentModelId: 9 } },
      false,
    ])(
      "malformed legacy model confirmation leaves its sibling eligible",
      async (reply) => {
        const source = (await readFile(peer, "utf8")).replace(
          "send(id, { result: { currentModelId: params.modelId } });",
          `send(id, {result: params.modelId==="legacy-id" ? ${JSON.stringify(reply)} : {currentModelId:params.modelId}});`,
        );
        process.env.TAUBE_TEST_PEER = join(cwd, "legacy.ts");
        await writeFile(process.env.TAUBE_TEST_PEER, source);
        await launcher(bin, codex.launcher, "codex", "legacy");
        const result = await getInventory(codex, cwd);
        expect(result.reason).toBeUndefined();
        expect(result.discovery.efforts).toEqual({
          "legacy-id": null,
          "other-id": [],
        });
      },
    );
    test("invalid legacy effort metadata does not poison the next acknowledgement", async () => {
      const source = (await readFile(peer, "utf8")).replace(
        "send(id, { result: { currentModelId: params.modelId } });",
        'send(id,{result:params.modelId==="legacy-id"?{configOptions:[{...modern.configOptions[2],options:null}]}:{currentModelId:params.modelId}});',
      );
      process.env.TAUBE_TEST_PEER = join(cwd, "legacy.ts");
      await writeFile(process.env.TAUBE_TEST_PEER, source);
      await launcher(bin, codex.launcher, "codex", "legacy");
      const result = await getInventory(codex, cwd);
      expect(result.discovery.efforts).toEqual({
        "legacy-id": null,
        "other-id": [],
      });
    });
    test("unusable model selector in session metadata invalidates the probe", async () => {
      const source = (await readFile(peer, "utf8")).replace(
        "id: selectorId,",
        "id: null,",
      );
      process.env.TAUBE_TEST_PEER = join(cwd, "session.ts");
      await writeFile(process.env.TAUBE_TEST_PEER, source);
      expect((await getInventory(codex, cwd)).reason).toBe(
        "inventory_unavailable",
      );
      expect(await readdir(home)).toEqual([]);
    });
    test.each([
      "deadline",
      "interrupt",
      "exit",
      "disconnect",
      "session",
      "launch",
    ])(
      "%s invalidates the target and evicts its cached success",
      async (failure) => {
        await getInventory(codex, cwd);
        const controller = new AbortController();
        const timer = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
          expect(ms).toBe(60_000);
          return failure === "deadline"
            ? controller.signal
            : new AbortController().signal;
        });
        try {
          if (failure === "session")
            await launcher(bin, codex.launcher, "codex", "auth-required");
          else if (failure === "launch")
            await writeFile(
              join(bin, codex.launcher),
              "#!/missing-interpreter\n",
            );
          else
            await failSwitch(
              models[1],
              failure === "exit"
                ? "process.exit(1)"
                : failure === "disconnect"
                  ? 'require("node:fs").closeSync(1)'
                  : 'log("blocked")',
            );
          const pending = getInventory(codex, cwd, {
            refresh: true,
            signal: failure === "interrupt" ? controller.signal : undefined,
          });
          if (failure === "deadline" || failure === "interrupt") {
            try {
              for (let i = 0; i < 200; i++) {
                if (
                  (await readFile(join(trace, "codex"), "utf8")).includes(
                    "blocked",
                  )
                )
                  break;
                await delay(10);
              }
            } finally {
              controller.abort();
            }
          }
          const result = await pending;
          if (!["session", "launch"].includes(failure))
            expect(result.discovery.efforts[models[0]]).toEqual(["low"]);
          expect(result.reason).toBe("inventory_unavailable");
          expect(() => filterRungs(ladder, {}, {}, { codex: result })).toThrow(
            /standard-id: inventory_unavailable[\s\S]*fast\[effort=high\]: inventory_unavailable[\s\S]*basic: inventory_unavailable/,
          );
          expect(await readdir(join(home, "inventory"))).not.toContain("codex");
        } finally {
          timer.mockRestore();
        }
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
