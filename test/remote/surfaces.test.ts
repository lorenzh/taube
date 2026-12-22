import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { host, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const cli = remoteHostCli();

test("local view stays identical without hosts and closed hosts need approval", async () => {
  await cli.localConfig({});
  const local = await cli.run(["surfaces"]);
  expect(await cli.run(["surfaces", "--host", "local"])).toBe(local);
  await cli.localConfig({ a: host("pi5") }, { hostPolicies: {} });
  expect(await cli.run(["surfaces", "--host", "local"])).toBe(local);
  const list = await cli.call("surfaces");
  expect(list.targets).toEqual(JSON.parse(local).targets);
  expect(list.hosts).toMatchObject([
    {
      name: "a",
      probeStatus: "skipped",
      targets: null,
      fix: { argv: ["taube", "hosts", "connect", "a"] },
    },
  ]);
  expect(await readdir(cli.paths.dir)).not.toContain("calls");
  const full = await cli.call("surfaces", "--full", "--all-hosts");
  expect(full.hosts[0].targets).toContainEqual(
    expect.objectContaining({ id: "claude", host: "a" }),
  );
  expect(
    full.targets.find((t: { id: string }) => t.id === "claude"),
  ).not.toHaveProperty("host");
  expect(full.targets.some((t: { registry?: unknown }) => t.registry)).toBe(
    true,
  );
});

test("a receiver never discovers its own hosts and old inventories keep unknown evidence", async () => {
  await cli.receiver("pi5", {
    hosts: { nested: host("down") },
    hostPolicies: { nested: { autoConnect: true } },
  });
  await cli.localConfig(
    { a: host("pi5"), legacy: host("partial-legacy") },
    {
      hostPolicies: { a: { autoConnect: true }, legacy: { autoConnect: true } },
    },
  );
  const remote = await cli.call("surfaces", "--host", "a", "--full");
  expect(remote).not.toHaveProperty("hosts");
  expect(remote.targets.some((t: { registry?: unknown }) => t.registry)).toBe(
    true,
  );
  const list = await cli.call("surfaces");
  expect(list.hosts[0].probeStatus).toBe("probed");
  expect(list.hosts[1].targets[0]).toMatchObject({
    host: "legacy",
    id: "codex",
    availability: null,
    authState: "unknown",
    checkedAt: null,
  });
});

test("unresponsive receivers share one deadline and preserve local discovery", async () => {
  await cli.localConfig({ a: host("slow"), b: host("slow") });
  const start = Date.now();
  const list = await cli.call("surfaces", "--all-hosts");
  expect(Date.now() - start).toBeLessThan(5500);
  expect(list.targets.length).toBeGreaterThan(0);
  for (const entry of list.hosts)
    expect(entry).toMatchObject({
      probeStatus: "failed",
      targets: null,
      errorCode: expect.any(String),
    });
});

test("caller, registry and model probes stay local", async () => {
  for (const args of [
    ["--caller"],
    ["--registry"],
    ["fixture", "--models", "--cwd", cli.paths.dir],
    ["--host", "a"],
  ]) {
    expect(
      await cli.run(["surfaces", ...args, "--all-hosts"], false),
    ).toContain("Usage:");
  }
  const env = { TAUBE_OFFLINE: "1" };
  for (const arg of ["--caller", "--registry"])
    expect(
      JSON.parse(await cli.run(["surfaces", arg], true, env)),
    ).not.toHaveProperty("hosts");
  await cli.receiver("local", {
    hosts: { a: host("pi5") },
    hostPolicies: { a: { autoConnect: true } },
  });
  expect(
    await cli.call("surfaces", "fixture", "--models", "--cwd", cli.paths.dir),
  ).not.toHaveProperty("hosts");
  expect(await readdir(cli.paths.dir)).not.toContain("calls");
});

test("live discovery stays bound to its generation even if the socket changes", async () => {
  await cli.localConfig({ a: host("pi5") }, { hostPolicies: {} });
  await cli.call("hosts", "connect", "a", "--json", "--no-check");
  const log = join(cli.paths.dir, "calls");
  await writeFile(log, "");
  const list = await cli.call("surfaces");
  expect(list.hosts[0]).toMatchObject({
    connection: "open",
    probeStatus: "probed",
  });
  expect(await readFile(log, "utf8")).toContain("ProxyCommand=false");
  await writeFile(log, "");
  const changed = JSON.parse(
    await cli.run(["surfaces"], true, { FAKE_REPLACE_ON_CHECK: "1" }),
  );
  expect(changed.hosts[0]).toMatchObject({
    probeStatus: "failed",
    targets: null,
    errorCode: "connection_lost",
  });
  expect(changed.targets).toEqual(list.targets);
  expect(await readFile(log, "utf8")).not.toContain("host-info");
});
