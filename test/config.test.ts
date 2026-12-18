import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { effectiveDefaults } from "../src/dispatch-defaults.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-config-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));
async function config(...args: string[]) {
  const child = Bun.spawn(
    [
      "node",
      resolve(import.meta.dir, "../src/cli.ts"),
      "config",
      ...args,
      "--output",
      "json",
    ],
    {
      env: { ...process.env, LOSOFT_TAUBE_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(out, err).not.toBe("");
  const result = JSON.parse(out);
  expect(code).toBe(result.error ? 1 : 0);
  return result;
}
test("root paths, validated mutations and concurrent writers preserve unrelated config", async () => {
  expect(await config("get")).toEqual({ key: null, value: {} });
  const file = join(home, "config.json");
  await writeFile(
    file,
    JSON.stringify({ unknown: { keep: true }, agents: {} }),
  );
  await config(
    "set",
    "defaults.targets.codex",
    '{"mode":"agent","model":"latest","allow":["edit"]}',
  );
  await config("set", "defaults.allow", "think,search");
  await config("remove", "defaults.allow", "think");
  await config("remove", "defaults.allow", "think");
  await Promise.all([
    config("set", "maxSessions", "3"),
    config("set", "defaults.permissionMode", "caller"),
    config("add", "defaults.allow", "read"),
    config("add", "defaults.allow", "fetch"),
  ]);
  const all = await config("get");
  expect(all.value).toMatchObject({
    unknown: { keep: true },
    agents: {},
    maxSessions: 3,
    defaults: { permissionMode: "caller" },
  });
  expect(all.value.defaults.allow.sort()).toEqual(["fetch", "read", "search"]);
  const effective = await config("list", "--effective", "--target", "codex");
  expect(effective).toMatchObject({
    target: "codex",
    values: { model: "latest", mode: "agent", permissionMode: "caller" },
    sources: {
      allow: ["defaults", "target"],
      output: "builtin",
      mode: "target",
    },
  });
  await config("unset", "defaults.targets.codex");
  await config("unset", "defaults.targets.codex");
  expect((await config("get", "defaults.targets.codex")).error.path).toBe(
    "defaults.targets.codex",
  );
  const before = await readFile(file, "utf8");
  for (const [key, value] of [
    ["defaults.targets.codex.typo", "x"],
    ["defaults.interruptNote", "maybe"],
    ["defaults.targets.codex.interruptNote", '"yes"'],
    ["agents.x", "{}"],
    ["defaults.output", "xml"],
    ["defaults.allow", "invalid"],
    ["defaults.model", "latest"],
  ]) {
    expect((await config("set", key, value)).error).toMatchObject({
      code: "invalid_config",
      path: key,
    });
  }
  expect(await readFile(file, "utf8")).toBe(before);
  await writeFile(file, '{"defaults":{"targets":{"x":{"typo":1}}}}');
  expect((await config("get")).error.path).toBe("defaults.targets.x.typo");
});
test("typed, target and registry ID precedence and CLI overrides", () => {
  const defaults = {
    permissionMode: "deny",
    targets: {
      typed: { mode: "typed", permissionMode: "caller" },
      id: { mode: "id" },
      registry: { mode: "registry" },
    },
  } as const;
  const target = { typedId: "typed", id: "id", registryId: "registry" };
  expect(effectiveDefaults(defaults, target).values).toMatchObject({
    mode: "typed",
    permissionMode: "caller",
  });
  expect(
    effectiveDefaults(defaults, target, { permissionMode: "deny" }).sources
      .permissionMode,
  ).toBe("cli");
  expect(
    effectiveDefaults(defaults, { ...target, typedId: "other" }).values.mode,
  ).toBe("id");
  expect(
    effectiveDefaults(defaults, { ...target, typedId: "other", id: "else" })
      .values.mode,
  ).toBe("registry");
});

test("sessionMode replaces the deprecated mode key in config and in --effective", async () => {
  await config("set", "defaults.targets.codex", '{"sessionMode":"agent"}');
  expect(
    await config("list", "--effective", "--target", "codex"),
  ).toMatchObject({
    values: { sessionMode: "agent", mode: "agent" },
    sources: { sessionMode: "target", mode: "target" },
  });
  const target = { typedId: "codex", id: "codex", registryId: "codex" };
  // The deprecated key still reads, and the new key wins inside one layer.
  expect(
    effectiveDefaults({ targets: { codex: { mode: "old" } } }, target).values,
  ).toMatchObject({ sessionMode: "old", mode: "old" });
  expect(
    effectiveDefaults(
      { targets: { codex: { mode: "old", sessionMode: "new" } } },
      target,
    ).values.sessionMode,
  ).toBe("new");
  // A newer key in a later layer wins over an older key below it.
  expect(
    effectiveDefaults({ targets: { codex: { mode: "old" } } }, target, {
      sessionMode: "cli",
    }).values,
  ).toMatchObject({ sessionMode: "cli", mode: "cli" });
});

test("interruptNote validates as a boolean and a target overrides the global value", async () => {
  expect(await config("set", "defaults.interruptNote", "false")).toEqual({
    key: "defaults.interruptNote",
    value: false,
  });
  await config("set", "defaults.targets.codex.interruptNote", "true");
  expect(
    await config("list", "--effective", "--target", "codex"),
  ).toMatchObject({
    values: { interruptNote: true },
    sources: { interruptNote: "target" },
  });
  expect(await config("list", "--effective")).toMatchObject({
    values: { interruptNote: false },
    sources: { interruptNote: "defaults" },
  });
  expect(effectiveDefaults({}).values.interruptNote).toBe(true);
  expect(effectiveDefaults({}).sources.interruptNote).toBe("builtin");
  expect(
    effectiveDefaults(
      { interruptNote: true, targets: { id: { interruptNote: false } } },
      { id: "id" },
    ).values.interruptNote,
  ).toBe(false);
});
