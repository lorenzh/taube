import "./fixtures/offline-registry.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverModels } from "../src/model-discovery.ts";
import type { Target } from "../src/targets.ts";

let temporary: string;
const home = process.env.LOSOFT_TAUBE_HOME;

beforeEach(async () => {
  temporary = await realpath(
    await mkdtemp(join(tmpdir(), "taube-model-discovery-")),
  );
  process.env.LOSOFT_TAUBE_HOME = join(temporary, "home");
});

afterEach(async () => {
  if (home === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = home;
  await rm(temporary, { recursive: true, force: true });
});

// An adapter that never answers keeps the probe open until discovery stops it.
const silent: Target = {
  id: "silent",
  launcher: "silent",
  argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
};

test("discovery reports an interruption before it resolves the adapter", async () => {
  const result = await discoverModels(silent, temporary, AbortSignal.abort());
  expect(result).toEqual({
    source: "unavailable",
    worktreeCommand: undefined,
    installedVersion: undefined,
    modelIds: null,
    modelError: "Model discovery was interrupted.",
  });
});

test("discovery reports an interruption while the probe waits", async () => {
  const result = await discoverModels(
    silent,
    temporary,
    AbortSignal.timeout(300),
  );
  expect(result).toMatchObject({
    modelIds: null,
    modelError: "Model discovery was interrupted.",
  });
  expect(result.source).not.toBe("unavailable");
});
