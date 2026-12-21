import { expect, test } from "bun:test";
import {
  link,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { repositoryId } from "../../src/worktrees/repository-owner.ts";
import { scanRepository } from "../../src/worktrees/repository-scan.ts";
import { host, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, call, run, invoke, localConfig } = remoteHostCli();
const url = "https://user:DO-NOT-PRINT@host.test/demo.git?token=DO-NOT-PRINT";
const id = repositoryId(url);
async function legacy(base: string) {
  const path = join(base, "repositories", id);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(
    join(path, "config"),
    `[core]\n bare = true\n[remote "origin"]\n url = ${url}\n`,
  );
  for (const name of ["first", "second"]) {
    const admin = join(path, "worktrees", name);
    const tree = join(path, ".worktrees", name);
    await mkdir(admin, { recursive: true });
    await mkdir(tree, { recursive: true });
    await writeFile(join(admin, "gitdir"), `${join(tree, ".git")}\n`);
    await writeFile(join(admin, "HEAD"), `ref: refs/heads/taube/${name}\n`);
  }
  return path;
}
test("SSH host probes use metadata while explicit list counts ignored bytes once", async () => {
  const receiver = join(paths.dir, "pi5");
  const cache = await legacy(receiver);
  const report = () => call("repositories", "list", "--host", "a", "--json");
  const hosts = () => call("hosts", "--json");
  await writeFile(
    join(paths.dir, "git"),
    '#!/bin/sh\necho git >> "$FAKE_ROOT/git-calls"\nexit 1\n',
    { mode: 0o700 },
  );
  const before = await hosts();
  const status = before.hosts.find(
    (h: { name: string }) => h.name === "a",
  ).status;
  expect(status.repositories).toEqual(["https://host.test/demo.git"]);
  expect(status.repositoryDetails[0]).toMatchObject({
    id,
    sizeBytes: null,
    worktreeCount: 2,
  });
  const initial = await report();
  const tree = join(cache, ".worktrees", "first");
  const ignored = join(tree, "ignored");
  await writeFile(ignored, Buffer.alloc(1024 * 1024));
  await link(ignored, join(tree, "again"));
  await symlink(paths.dir, join(tree, "outside"));
  const measured = await report();
  expect(measured.host).toBe("a");
  const row = measured.repositories[0];
  expect(row.sizeBytes - initial.repositories[0].sizeBytes).toBe(1024 * 1024);
  expect(row.worktrees).toHaveLength(2);
  expect(row.worktrees).toContainEqual(
    expect.objectContaining({
      path: tree,
      branch: "taube/first",
      orphan: true,
      sizeBytes: 1024 * 1024,
    }),
  );
  const after = await hosts();
  expect(
    after.hosts.find((h: { name: string }) => h.name === "a").status
      .repositoryDetails[0].sizeBytes,
  ).toBe(row.sizeBytes);
  expect(await run(["hosts"])).toContain("repos 1 (");
  expect(await readdir(paths.dir)).not.toContain("git-calls");
  expect(
    JSON.stringify([before, after, measured]) +
      (await readFile(join(paths.home, "host-status.json"), "utf8")),
  ).not.toContain("DO-NOT-PRINT");
  expect(await readdir(receiver)).not.toContain("repository-state");
  expect(await readFile(join(cache, "config"), "utf8")).toContain(url);
});
test("local inventory keeps missing origins, isolates broken directories and bounds scans", async () => {
  const path = await legacy(paths.home);
  await writeFile(join(path, "config"), "[core]\n bare = true\n");
  await mkdir(join(paths.home, "repositories", "f".repeat(64)));
  const { repositories } = await call("repositories", "list", "--json");
  expect(repositories).toHaveLength(2);
  expect(repositories[0]).toMatchObject({
    url: null,
    source: "unknown",
    errorCode: null,
  });
  expect(repositories[1].errorCode).toBe("repository_invalid");
  await expect(scanRepository(path, 0, new Set())).rejects.toThrow(
    "repository_scan_timeout",
  );
  await expect(
    scanRepository(path, Infinity, new Set([join(path, ".worktrees")])),
  ).rejects.toThrow("unsafe_path");
});
test("old host metadata stays readable and cannot authorize inventory", async () => {
  const old = await call("host-info", "--json");
  old.taubeVersion = "0.7.9";
  delete old.status.repositoryDetails;
  old.status.repositories = [url];
  const script = join(paths.dir, "old");
  await writeFile(script, `#!/bin/sh\necho '${JSON.stringify(old)}'\n`, {
    mode: 0o700,
  });
  await localConfig({ a: { ...host("pi5"), command: [script] } });
  const status = (await call("hosts", "--json")).hosts[1].status;
  expect(status.repositoryDetails).toBeUndefined();
  expect(JSON.stringify(status)).not.toContain("DO-NOT-PRINT");
  const result = await invoke([
    "repositories",
    "list",
    "--host",
    "a",
    "--json",
  ]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out).errorCode).toBe("host_too_old");
  const prune = await invoke([
    "repositories",
    "prune",
    "--id",
    id,
    "--apply",
    "--host",
    "a",
    "--json",
  ]);
  expect(prune.code).toBe(1);
  expect(JSON.parse(prune.out).errorCode).toBe("host_too_old");
});
