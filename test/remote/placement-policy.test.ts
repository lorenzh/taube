import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { host, json, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const cli = remoteHostCli();
const args = [
  "dispatch",
  "fixture",
  "--host",
  "auto",
  "--host-label",
  "build",
  "--prompt",
  "test",
  "--output",
  "json",
];
const calls = async () =>
  (await readFile(join(cli.paths.dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
async function authenticated() {
  await json(join(cli.paths.dir, "pi5/auth/fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
}

test("unapproved destinations and setup profiles make no SSH attempt", async () => {
  await cli.localConfig(
    {
      a: host("pi5"),
      jump: host("via-jump"),
      other: { ...host("b"), labels: ["other"] },
    },
    { hostPolicies: { a: { autoConnect: false } } },
  );
  const result = await cli.invoke(args, {
    SSH_AUTH_SOCK: join(cli.paths.dir, "agent"),
  });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({
    errorCode: "no_eligible_host",
    hosts: [
      {
        name: "a",
        reason: "connection_required",
        fix: {
          argv: [
            "taube",
            "config",
            "set",
            "hostPolicies.a.autoConnect",
            "true",
          ],
        },
      },
      { name: "jump", reason: "connection_required" },
      { name: "other", reason: "label_mismatch" },
    ],
  });
  await cli.run(
    ["config", "set", "hostPolicies.a.autoConnect", '"true"'],
    false,
  );
  await cli.run(["config", "set", "hostPolicies.a.autoConnect", "true"]);
  for (const flag of ["--setup", "--setup-profile"])
    expect((await cli.invoke([...args, flag, "build"])).code).toBe(1);
  expect(await readdir(cli.paths.dir)).not.toContain("calls");
  await authenticated();
  expect((await cli.call(...args)).host).toBe("a");
  expect((await calls()).every((row) => row.includes("pi5"))).toBe(true);
});

test("explicit host and a live approved master work without autoConnect", async () => {
  await cli.localConfig({ a: host("pi5") }, { hostPolicies: {} });
  await authenticated();
  await cli.call("hosts", "connect", "a", "--json");
  await writeFile(join(cli.paths.dir, "calls"), "");
  expect((await cli.call(...args)).host).toBe("a");
  const remote = (await calls()).filter((row) => !row.includes("-O"));
  expect(remote.length).toBeGreaterThan(1);
  expect(remote.every((row) => row.includes("ProxyCommand=false"))).toBe(true);
  await cli.call("hosts", "disconnect", "a", "--json");
  expect((await cli.invoke(args)).code).toBe(1);
  expect(
    (
      await cli.call(
        "dispatch",
        "fixture",
        "--host",
        "a",
        "--prompt",
        "named",
        "--output",
        "json",
      )
    ).host,
  ).toBe("a");
});

test("a failed login is never retried while another host waits for authentication", async () => {
  await cli.localConfig({ a: host("pi5"), denied: host("denied") });
  const result = await cli.invoke([...args, "--host-wait-ms", "3000"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({
    errorCode: "no_eligible_host",
    hosts: [
      {
        name: "a",
        reason: expect.stringMatching(/^(adapter_auth_unknown|timeout)$/),
      },
      { name: "denied", reason: "auth_required" },
    ],
  });
  const attempts = await calls();
  expect(attempts.filter((row) => row.includes("denied"))).toHaveLength(1);
  expect(
    attempts.filter((row) => row.includes("pi5")).length,
  ).toBeLessThanOrEqual(3);
});

test("an existing automatic route does not authorize reconnection", async () => {
  await authenticated();
  const request = [...args, "--detach", "--request-id", "replay"];
  const first = await cli.call(...request);
  await cli.call("sessions", "wait", first.sessionId, "--host", "a", "--all");
  await cli.run(["config", "unset", "hostPolicies"]);
  await writeFile(join(cli.paths.dir, "calls"), "");
  const retry = await cli.invoke(request);
  expect(retry.code).toBe(1);
  expect(JSON.parse(retry.out).errorCode).toBe("no_eligible_host");
  expect(await readFile(join(cli.paths.dir, "calls"), "utf8")).toBe("");
});
