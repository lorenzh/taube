import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admissionFailure } from "../../src/remote/admission.ts";
import { configIdentity } from "../../src/remote/control.ts";
import { readFrame } from "../../src/remote/environment-probe.ts";
import { checkEnvironment, launchFor } from "../../src/remote/host-check.ts";
import {
  beginCheck,
  type LaunchPlan,
  launchState,
} from "../../src/remote/launch-state.ts";
import { probeRouter, productionProbe } from "../../src/remote/probe-route.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

const config = { ssh: "fixture" };
const plan: LaunchPlan = {
  schemaVersion: 1,
  ssh: config.ssh,
  configHash: configIdentity(config),
  checkedAt: "2026-01-01T00:00:00.000Z",
  platform: "Linux",
  loginPath: "/bin",
  command: ["/bin/taube"],
  source: "login-path",
  taubeVersion: "0.8.0",
  node: "v24.0.0",
};
const reply = {
  code: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  overflow: false,
};
let home: string;
const originalHome = process.env.LOSOFT_TAUBE_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-launch-"));
  process.env.LOSOFT_TAUBE_HOME = home;
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ hosts: { test: config } }),
  );
});
afterEach(async () => {
  if (originalHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const start = (implicit = false) =>
  beginCheck("test", {
    deadline: Date.now() + 5000,
    generation: null,
    implicit,
  });
const publish = async () => ({ plan, readOnly: true });

test("interrupted writers leave an invalid plan and a superseded writer cannot publish or invalidate", async () => {
  expect((await launchState("test", config)).seen).toBe(false);
  const old = await start();
  expect(await launchState("test", config)).toMatchObject({
    seen: true,
    plan: null,
  });
  expect(await start(true)).toBe("check_in_progress");

  const newer = await start();
  await expect(
    (typeof newer === "function" ? newer : async () => {})(async () => {
      throw new Error("publication interrupted");
    }),
  ).rejects.toThrow("publication interrupted");
  expect(typeof old === "function" && (await old(publish))).toBe(
    "check_superseded",
  );
  expect(typeof old === "function" && (await old(async () => "timeout"))).toBe(
    "check_superseded",
  );
  expect((await launchState("test", config)).plan).toBeNull();

  const repair = await start();
  expect(typeof repair === "function" && (await repair(publish))).toBeNull();
  expect((await launchState("test", config)).plan).toEqual(plan);
  expect(
    await launchState("test", { ...config, command: ["taube"] }),
  ).toMatchObject({ seen: true, plan: null });
  expect(await launchState("test", { ssh: "replacement" })).toMatchObject({
    seen: true,
    plan: null,
  });
});

test("admission gets one typed request and cannot fall back on loss or while disabled", async () => {
  const request = {
    host: "test",
    config,
    generation: "fixture-generation",
    deadline: Date.now() + 1000,
  };
  const expected = {
    host: "test",
    destination: config.ssh,
    configIdentity: configIdentity(config),
    generation: request.generation,
    deadline: request.deadline,
  };
  let calls = 0;
  const admit: Parameters<typeof probeRouter>[0] = async (actual, command) => {
    calls++;
    expect(actual).toEqual(expected);
    expect(command).toBe("probe");
    return admissionFailure(actual.host, true);
  };
  await expect(productionProbe(request, "probe")).rejects.toMatchObject({
    errorCode: "admission_unsupported",
  });
  await expect(
    probeRouter(admit, false)(request, "probe"),
  ).rejects.toMatchObject({ errorCode: "admission_unsupported" });
  expect(calls).toBe(0);
  await expect(probeRouter(admit)(request, "probe")).rejects.toMatchObject({
    errorCode: "connection_lost",
  });
  expect(calls).toBe(1);
});

function admittedReply(command: string) {
  const frame = /taube-[a-f0-9]{36}/.exec(command)?.[0];
  const info = JSON.stringify({
    protocolVersion: 1,
    status: {
      slots: { limit: null, used: 0, free: null },
      targetSlots: {},
      targetPools: {},
      adapters: [],
    },
  });
  return {
    ...reply,
    stdout: [
      frame,
      "ready",
      "Linux",
      "/bin",
      "v24.0.0",
      "no",
      "login-path",
      "0.8.0",
      info,
      "_inspect-host-v1",
      "/bin/taube",
      frame,
      "",
    ].join("\0"),
  };
}

test("a check revalidates the configuration and master generation before publication", async () => {
  const connection = (masterGeneration: string) => ({
    connection: "open" as const,
    connectionErrorCode: null,
    masterGeneration,
  });
  const first = connection("first"),
    replacement = connection("replacement");
  let observed = first;
  const deadline = Date.now() + 2200;
  const rotated = await checkEnvironment("test", config, {
    requireMaster: true,
    connection: async () => observed,
    deadline,
    probe: probeRouter(async (request, command) => {
      expect(request.deadline).toBe(deadline);
      expect(request.generation).toBe("first");
      observed = replacement;
      return admittedReply(command);
    }),
  });
  expect(rotated.result.errorCode).toBe("connection_lost");
  expect((await launchState("test", config)).plan).toBeNull();

  const changed = await checkEnvironment("test", config, {
    requireMaster: true,
    connection: async () => observed,
    probe: probeRouter(async (_, command) => {
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({ hosts: { test: { ssh: "new" } } }),
      );
      return admittedReply(command);
    }),
  });
  expect(changed.result.errorCode).toBe("check_superseded");
  expect((await launchState("test", config)).plan).toBeNull();
});

test("an admitted plan has no batch relay authority after master loss", async () => {
  const { result } = await checkEnvironment("test", config, {
    requireMaster: true,
    connection: async () => ({
      connection: "open",
      connectionErrorCode: null,
      masterGeneration: "first",
    }),
    probe: probeRouter(async (_, command) => admittedReply(command)),
  });
  expect(result.plan).toBeDefined();
  expect((await launchState("test", config)).generation).toBe("first");
  await expect(
    launchFor("test", config, Date.now() + 1000),
  ).rejects.toMatchObject({ errorCode: "connection_lost" });
});

test("frame parser rejects extra, truncated, oversized and timed-out replies", () => {
  const frame = "nonce";
  const stdout = [frame, "taube_missing", "Linux", frame, ""].join("\0");
  expect(readFrame({ ...reply, stdout }, frame)).toEqual([
    "taube_missing",
    "Linux",
  ]);
  for (const invalid of [
    `${stdout}banner`,
    stdout.slice(0, -5),
    "x".repeat(262145),
  ]) {
    expect(() => readFrame({ ...reply, stdout: invalid }, frame)).toThrow();
  }
  expect(() => readFrame({ ...reply, stdout, timedOut: true }, frame)).toThrow(
    "timeout",
  );
});

test("a killed lock holder leaves durable invalidation and SQLite admits a repair", async () => {
  const script = `
import { beginCheck } from "./src/remote/launch-state.ts";
const finish = await beginCheck("test", { deadline: Date.now() + 5000, generation: null, implicit: false });
await finish(async () => {
  console.log("holding");
  await new Promise(() => setInterval(() => {}, 1000));
});
`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: join(import.meta.dir, "../.."),
    env: { ...process.env, LOSOFT_TAUBE_HOME: home },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      "holding\n",
    );
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    reader.releaseLock();
  }
  expect(await launchState("test", config)).toMatchObject({
    seen: true,
    plan: null,
  });
  const repair = await start();
  expect(typeof repair === "function" && (await repair(publish))).toBeNull();
  expect((await launchState("test", config)).plan).toEqual(plan);
});
