import { expect, test } from "bun:test";
import { join } from "node:path";
import { json, remoteHostCli, root } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, receiver, invoke, call } = remoteHostCli();
const peer = join(root, "fixtures/auth-agent.ts");
const agent = (mode: string) => ({
  argv: [
    "env",
    `TAUBE_TEST_AUTH_MODE=${mode}`,
    `TAUBE_TEST_AUTH_TRACE=${join(paths.dir, "trace")}`,
    "node",
    peer,
  ],
});
const previous = { authenticated: true, checkedAt: "2026-01-01T00:00:00.000Z" };
async function setup(mode: string) {
  await receiver("pi5", {
    agents: { fixture: agent(mode), healthy: agent("not_required") },
  });
  await json(join(paths.dir, "pi5/auth/fixture.json"), previous);
}

test("remote auth check invalidates a warm inventory and reports the expired login", async () => {
  await setup("unauthenticated");
  const inventory = async () =>
    (await call("hosts", "--json")).hosts[1].status.adapters;
  expect(await inventory()).toContainEqual(
    expect.objectContaining({ id: "fixture", authenticated: true }),
  );
  const { code, out, err } = await invoke([
    "auth",
    "check",
    "fixture",
    "--host",
    "a",
  ]);
  expect(code, err).toBe(1);
  const expired = {
    authenticated: false,
    authState: "unauthenticated",
    method: "auth/status",
    errorCode: "adapter_auth_required",
    checkStatus: "ok",
  };
  expect(JSON.parse(out)).toMatchObject({
    host: "a",
    target: "fixture",
    ...expired,
  });
  expect(await inventory()).toContainEqual(
    expect.objectContaining({ id: "fixture", ...expired }),
  );
});

test("hosts check skips on request and isolates a broken adapter from a healthy one", async () => {
  await setup("startup-exit");
  const check = (...args: string[]) =>
    call("hosts", "check", "a", "--json", ...args);
  expect(await check("--skip-auth")).not.toHaveProperty("adapters");
  const result = await check();
  expect(result.adapters, JSON.stringify(result)).toContainEqual(
    expect.objectContaining({
      id: "fixture",
      authenticated: null,
      authState: "unknown",
      checkStatus: "failed",
      errorCode: "auth_check_failed",
      previous: expect.objectContaining(previous),
    }),
  );
  expect(result.adapters).toContainEqual(
    expect.objectContaining({
      id: "healthy",
      authenticated: true,
      authState: "not_required",
      checkStatus: "ok",
    }),
  );
});

test("an inconclusive login invalidates a prior true for auto placement", async () => {
  await setup("session-ready");
  const check = await call("hosts", "check", "a", "--json");
  expect(check.adapters).toContainEqual(
    expect.objectContaining({
      id: "fixture",
      authState: "unknown",
      authenticated: null,
      method: "session/new",
      checkStatus: "ok",
    }),
  );
  const result = await invoke([
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "unix",
    "--prompt",
    "test",
  ]);
  expect(result.code).toBe(1);
  expect(result.err + result.out).toContain("No eligible host");
});

test("host refresh refuses package runners even in literal adapter commands", async () => {
  const { writeFile, access } = await import("node:fs/promises");
  const runner = join(paths.dir, "npx");
  const started = join(paths.dir, "download");
  await writeFile(runner, `#!/bin/sh\ntouch '${started}'\nexit 1\n`, {
    mode: 0o700,
  });
  await receiver("pi5", {
    agents: { fixture: { argv: [runner, "--yes", "fake-agent"] } },
  });
  const result = await call("hosts", "check", "a", "--json");
  expect(result.adapters).toContainEqual(
    expect.objectContaining({
      id: "fixture",
      checkStatus: "failed",
      method: null,
    }),
  );
  await expect(access(started)).rejects.toMatchObject({ code: "ENOENT" });
});
