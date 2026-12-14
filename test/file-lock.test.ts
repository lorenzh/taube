import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../src/session-lease.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "taube-file-lock-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

test("an existing-only lock acquires a lock file that exists", async () => {
  const path = join(dir, "writer.lock");
  await writeFile(path, "", { mode: 0o600 });
  expect(await withFileLock(path, async () => "ran", 0, true)).toBe("ran");
});

test("an existing-only lock neither creates a missing file nor its directory", async () => {
  const path = join(dir, "run", "writer.lock");
  expect(await withFileLock(path, async () => "ran", 0, true)).toBeUndefined();
  expect(await exists(join(dir, "run"))).toBe(false);
  await mkdir(join(dir, "run"));
  expect(await withFileLock(path, async () => "ran", 0, true)).toBeUndefined();
  expect(await exists(path)).toBe(false);
});

test("an existing-only lock keeps exclusive ownership", async () => {
  const path = join(dir, "writer.lock");
  await writeFile(path, "");
  const inner = await withFileLock(
    path,
    () => withFileLock(path, async () => "second", 0, true),
    0,
    true,
  );
  expect(inner).toBeUndefined();
});

test("an existing-only waiter does not recreate a lock that prune removed", async () => {
  const path = join(dir, "writer.lock");
  await writeFile(path, "");
  let waiter: Promise<string | undefined> | undefined;
  await withFileLock(
    path,
    async () => {
      waiter = withFileLock(path, async () => "ran", scaled(10_000), true);
      await Bun.sleep(scaled(300));
      await rm(path);
    },
    0,
    true,
  );
  expect(await waiter).toBeUndefined();
  expect(await exists(path)).toBe(false);
});

test("a waiting writer leaves a replacement lock in place", async () => {
  const path = join(dir, "writer.lock");
  await writeFile(path, "");
  let waiter: Promise<string | undefined> | undefined;
  await withFileLock(path, async () => {
    waiter = withFileLock(path, async () => "ran", scaled(10_000), true);
    // Wait until the contender has pinned the original lock.
    const deadline = Date.now() + scaled(5_000);
    while ((await stat(path)).nlink === 1 && Date.now() < deadline)
      await Bun.sleep(10);
    expect((await stat(path)).nlink).toBeGreaterThan(1);
    await rm(path);
    await writeFile(path, "replacement");
  });
  expect(await waiter).toBeUndefined();
  expect(await Bun.file(path).text()).toBe("replacement");
});

test("a waiter exits after prune retires the whole run directory", async () => {
  const run = join(dir, "run");
  const retired = join(dir, "retired");
  const path = join(run, "writer.lock");
  let waiter: Promise<string | undefined> | undefined;
  await withFileLock(path, async () => {
    waiter = withFileLock(path, async () => "ran", scaled(10_000), true);
    await Bun.sleep(scaled(300));
    await rename(run, retired);
    await rm(retired, { recursive: true });
  });
  expect(await waiter).toBeUndefined();
  expect(await exists(run)).toBe(false);
});

test("an ordinary lock creates its file and directory", async () => {
  const path = join(dir, "nested", "a.lock");
  expect(await withFileLock(path, async () => "ran", 0)).toBe("ran");
  expect(await exists(path)).toBe(true);
});

// Bun's SQLite differs from Node's, and Node 22.13 cannot open file: URIs.
// Run the lock under the Node that users have. CI repeats this on 22.13.
test("the lock runs under Node for ordinary and existing-only use", () => {
  const script = `
    import { writeFileSync, existsSync } from "node:fs";
    import { join } from "node:path";
    import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "../src/session-lease.ts"))};
    const dir = process.argv[1];
    const path = join(dir, "writer.lock");
    const created = await withFileLock(path, async () => "created", 0);
    const existing = await withFileLock(path, async () => "existing", 0, true);
    const missing = await withFileLock(join(dir, "gone.lock"), async () => "x", 0, true);
    console.log(JSON.stringify({ created, existing, missing: missing ?? null, gone: existsSync(join(dir, "gone.lock")) }));
  `;
  const result = Bun.spawnSync(
    [
      "node",
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      script,
      dir,
    ],
    { env: { ...process.env, NODE_OPTIONS: "", NODE_NO_WARNINGS: "1" } },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
    created: "created",
    existing: "existing",
    missing: null,
    gone: false,
  });
});
