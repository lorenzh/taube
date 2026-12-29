import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../../src/worktree.ts";
import { repositoryId } from "../../src/worktrees/repository-owner.ts";
import { remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, invoke, run } = remoteHostCli();
const args = (url: string, target = "fixture") => [
  "dispatch",
  target,
  "--host",
  "a",
  "--repo",
  url,
  "--ref",
  "main",
  "--prompt",
  "test",
  "--output",
  "json",
];
const secret = "FIXTURE_CREDENTIAL_286";
test("reject secrets before a fake SSH call and scrub old inventory on reuse", async () => {
  const url = `https://user:${secret}@invalid.test/repo?sig=${secret}`;
  for (const [value, errorCode] of [
    [url, "repo_url_has_credentials"],
    ["foo::bad", "repo_transport_denied"],
  ]) {
    const { code, out, err } = await invoke(args(value));
    expect(code).toBe(1);
    expect(JSON.parse(out).errorCode).toBe(errorCode);
    expect(out + err).not.toContain(secret);
  }
  expect(await Bun.file(join(paths.dir, "calls")).exists()).toBe(false);
  const command = ["hosts", "--json"];
  await run(command);
  const file = join(paths.home, "host-status.json");
  const cache = JSON.parse(await readFile(file, "utf8"));
  cache.rows[0].observation.status.repositories = [url];
  await writeFile(file, JSON.stringify(cache));
  expect(await run(command)).not.toContain(secret);
  expect(await readFile(file, "utf8")).not.toContain(secret);
});
test("adapter lookup failure after checkout leaves no branch, worktree or live claim", async () => {
  const source = join(paths.dir, "repo");
  await git(paths.dir, "init", "-b", "main", source);
  await git(
    source,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const result = await invoke([
    ...args(source, "claude"),
    "--installed-only",
    "--allow-project-launcher",
  ]);
  expect(result.code).toBe(1);
  const id = repositoryId(source);
  const root = join(paths.dir, "pi5", "repositories", id);
  const record = join(paths.dir, "pi5", "repository-state", `${id}.json`);
  expect(await Bun.file(record).exists(), result.out + result.err).toBe(true);
  expect(await readdir(join(root, ".worktrees"))).toEqual([]);
  expect(await git(root, "branch", "--list", "taube/*")).toBe("");
  expect(JSON.parse(await readFile(record, "utf8")).claims).toEqual([]);
});
