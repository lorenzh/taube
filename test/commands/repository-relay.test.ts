import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { host, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, invoke, call, localConfig } = remoteHostCli();

const list = (name: string) => ["repositories", "list", "--host", name];
const check = (name: string) => [
  "repositories",
  "check",
  "fixture:/repo",
  "--ref",
  "main",
  "--host",
  name,
];

test.each([
  ["list", list],
  ["check", check],
])("repositories %s rejects an unknown host", async (_name, command) => {
  const json = await invoke([...command("missing"), "--json"]);
  expect(json.code).toBe(1);
  expect(json.out.trim()).toBe('{"host":"missing","errorCode":"unknown_host"}');
  const text = await invoke(command("missing"));
  expect(text.code).toBe(1);
  expect(text.err.trim()).toBe("missing: unknown_host");
});

test("only repositories check adds the host fix when the host is too old", async () => {
  const info = await call("host-info", "--json");
  info.taubeVersion = "0.7.9";
  delete info.status.repositoryDetails;
  delete info.status.repositoryCheck;
  const script = join(paths.dir, "old");
  await writeFile(script, `#!/bin/sh\necho '${JSON.stringify(info)}'\n`, {
    mode: 0o700,
  });
  await localConfig({ a: { ...host("pi5"), command: [script] } });
  const listed = await invoke([...list("a"), "--json"]);
  expect(listed.code).toBe(1);
  expect(listed.out.trim()).toBe('{"host":"a","errorCode":"host_too_old"}');
  const checked = await invoke([...check("a"), "--json"]);
  expect(checked.code).toBe(1);
  expect(Object.keys(JSON.parse(checked.out))).toEqual([
    "host",
    "errorCode",
    "fix",
  ]);
});

test("a relayed inventory is reported under the named host", async () => {
  expect(await call(...list("a"), "--json")).toEqual({
    host: "a",
    repositories: [],
  });
});
