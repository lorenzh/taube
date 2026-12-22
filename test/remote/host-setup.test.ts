// Covers src/remote/host-setup.ts and src/remote/setup-transaction.ts: the
// destination transaction, its locking, staging, verification, publication and
// recovery. The consent prompt, the flags and the JSON surface of
// `taube hosts check` live in test/remote-hosts.test.ts.
import { beforeEach, expect, test } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { command, remoteHostCli, root } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

const cli = remoteHostCli();
const { npmFixture, receiver } = cli;
// The harness replaces its paths in its own hook, which runs first.
let dir: string, home: string;
beforeEach(() => {
  ({ dir, home } = cli.paths);
});

test("host setup maps offline npm, unavailable versions and failed proof and can retry", async () => {
  const { check, base, version } = await npmFixture();
  for (const [mode, errorCode] of [
    ["offline", "install_failed"],
    ["unavailable", "version_unavailable"],
    ["unverified", "install_failed"],
  ]) {
    expect(await check(["--install"], { FAKE_NPM_MODE: mode })).toMatchObject({
      code: 1,
      result: { setup: { method: "npm", status: "failed", errorCode } },
    });
    expect(await readdir(base)).toEqual([`.setup-${version}`]);
  }
  await expect(stat(join(dir, "pi5/unverified-ran"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
});

test("host setup serializes two callers with distinct local launch plans", async () => {
  const { check, version, base } = await npmFixture();
  const other = join(dir, "other");
  await mkdir(other);
  await cp(join(home, "config.json"), join(other, "config.json"));
  const results = await Promise.all([
    check(["--install"], { FAKE_NPM_MODE: "concurrent" }),
    check(["--install"], {
      FAKE_NPM_MODE: "concurrent",
      LOSOFT_TAUBE_HOME: other,
    }),
  ]);
  expect(results.map((x) => x.code)).toEqual([0, 0]);
  expect(results.map((x) => x.result.setup.status).sort()).toEqual([
    "already_installed",
    "installed",
  ]);
  expect((await readdir(base)).sort()).toEqual([`.setup-${version}`, version]);
  expect(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
  ).toHaveLength(1);
  for (const local of [home, other]) {
    expect(
      JSON.parse(await readFile(join(local, "hosts/a.json"), "utf8")).source,
    ).toBe("versioned");
  }
});

test("host setup retries a staging collision without reusing the collided directory", async () => {
  const { check, base } = await npmFixture();
  expect(
    await check(["--install"], { FAKE_SETUP_COLLISION: "yes" }),
  ).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  const collided = await readFile(join(dir, "pi5/collision-once"), "utf8");
  expect(await readdir(join(base, collided))).toEqual([]);
  const executed = JSON.parse(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim(),
  );
  expect(executed[2]).not.toBe(join(base, collided));
});

test("host setup reclaims only identified inactive staging under the destination lock", async () => {
  const { check, base, version } = await npmFixture();
  const lock = join(base, `.setup-${version}`);
  await mkdir(lock, { recursive: true, mode: 0o700 });
  const marker = async (group: number | null) => {
    const name = `.staging-${version}-${crypto.randomUUID()}`;
    const folder = join(base, name);
    await mkdir(folder, { mode: 0o700 });
    const details = await stat(folder, { bigint: true });
    const stage = [details.dev, details.ino, details.birthtimeNs].join(":");
    // The setup transaction ignores group-writable markers, even under umask 0002.
    await writeFile(
      join(lock, name),
      JSON.stringify({ schema: 1, stage, group }),
      { mode: 0o600 },
    );
    return { name, folder };
  };
  const owner = Bun.spawn(
    [
      "python3",
      "-c",
      "import os,sys; os.setsid(); print(os.getpid(), flush=True); sys.stdin.read()",
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  const reader = owner.stdout.getReader();
  const group = Number(new TextDecoder().decode((await reader.read()).value));
  expect(group).toBeGreaterThan(1);
  const active = await marker(group);
  const abandoned = await marker(2147483647);
  const unrelated = join(base, `.staging-${version}-${crypto.randomUUID()}`);
  await mkdir(unrelated, { mode: 0o700 });
  try {
    expect(await check(["--install"])).toMatchObject({
      code: 1,
      result: { setup: { status: "failed" } },
    });
    await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readdir(active.folder)).toEqual([]);
  } finally {
    owner.stdin.end();
    await owner.exited;
  }
  await unlink(join(lock, active.name));
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  await expect(stat(abandoned.folder)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readdir(active.folder)).toEqual([]);
  expect(await readdir(unrelated)).toEqual([]);
});

test("host setup handles destination permissions without npm", async () => {
  const { check, base, version } = await npmFixture();
  await mkdir(base, { recursive: true, mode: 0o700 });
  const blocker = join(base, `.setup-${version}`);
  const rootUser = process.getuid?.() === 0;
  if (rootUser) await writeFile(blocker, "unrelated");
  else await chmod(base, 0o500);
  try {
    expect(await check(["--install"])).toMatchObject({
      code: 1,
      result: { setup: { status: "failed", errorCode: "install_failed" } },
    });
    await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    if (rootUser) await unlink(blocker);
    else await chmod(base, 0o700);
  }
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
});

test("host setup leaves an older running process able to load its original split module", async () => {
  const { check, base } = await npmFixture();
  const old = join(base, "0.0.1");
  await mkdir(old, { recursive: true, mode: 0o700 });
  const chunk = join(old, "chunk.mjs");
  await writeFile(chunk, 'export default "older session chunk";');
  const session = Bun.spawn(
    [
      command[0],
      "--input-type=module",
      "-e",
      'console.log("ready"); for await (const _ of process.stdin) break; console.log((await import(process.argv[1])).default);',
      chunk,
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  const reader = session.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      "ready\n",
    );
    expect(await check(["--install"])).toMatchObject({
      code: 0,
      result: { setup: { status: "installed" } },
    });
    session.stdin.write("continue\n");
    session.stdin.end();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      "older session chunk\n",
    );
    expect(await session.exited).toBe(0);
  } finally {
    session.stdin.end();
    await session.exited;
  }
});

test("host setup never automatically replays uncertain delivery", async () => {
  const { check } = await npmFixture();
  for (const boundary of ["before", "after"]) {
    expect(
      await check(["--install"], { FAKE_SETUP_TRANSPORT: boundary }),
    ).toMatchObject({
      code: 1,
      result: { setup: { status: "failed", errorCode: "unreachable" } },
    });
    if (boundary === "before")
      await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
        code: "ENOENT",
      });
  }
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "skipped" } },
  });
  expect(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
  ).toHaveLength(1);
});

test("host setup reports failed published-location verification and invalidates the plan", async () => {
  const { check, base, version } = await npmFixture();
  const result = await check(["--install"], { FAKE_BREAK_PUBLISHED: "1" });
  expect(result).toMatchObject({
    code: 1,
    result: {
      errorCode: "taube_failed",
      fix: null,
      taube: { status: "failed", command: null, source: null },
      setup: { status: "failed", errorCode: "install_failed" },
    },
  });
  expect(
    JSON.parse(await readFile(join(home, "hosts/a.json"), "utf8")),
  ).toMatchObject({
    invalid: true,
  });
  expect((await readdir(base)).sort()).toEqual([`.setup-${version}`, version]);
});

const inspectionFixture = join(root, "test/fixtures/setup-inspection.cjs");
const inspectionOptions = `--require=${inspectionFixture}`;
async function inspectionEvents() {
  const lines = (await readFile(join(dir, "inspection"), "utf8"))
    .trim()
    .split("\n");
  return lines.map(
    (line) =>
      JSON.parse(line) as { kind: string; entry: string; operation: string },
  );
}

test("host setup --skip-auth verifies staged and published launchers without package, adapter or filesystem side effects", async () => {
  const { check, path, base, version } = await npmFixture();
  const fakeAdapter = join(path, "fixture-adapter");
  await writeFile(fakeAdapter, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const control = Bun.spawnSync(
    [
      command[0],
      "-e",
      'require("node:fs").writeFileSync(process.argv[1], "control");' +
        'delete process.env.FAKE_VERIFY_CONTROL;const {spawnSync}=require("node:child_process");spawnSync("npm", []);spawnSync(process.argv[2], []);',
      join(dir, "control-write"),
      fakeAdapter,
    ],
    {
      env: {
        ...process.env,
        PATH: path,
        FAKE_ROOT: dir,
        NODE_OPTIONS: inspectionOptions,
        FAKE_VERIFY_CONTROL: "1",
      },
    },
  );
  expect(control.exitCode, control.stderr.toString()).toBe(0);
  expect((await inspectionEvents()).map((event) => event.kind)).toEqual([
    "entry",
    "filesystem",
    "package",
    "adapter",
  ]);
  await unlink(join(dir, "inspection"));
  await unlink(join(dir, "npm-calls"));
  await receiver("pi5", { agents: { fixture: { argv: [fakeAdapter] } } });
  expect(
    await check(["--install", "--skip-auth"], {
      NODE_OPTIONS: inspectionOptions,
    }),
  ).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  const events = await inspectionEvents();
  for (const operation of ["--version", "_inspect-host-v1"]) {
    expect(events).toContainEqual({
      kind: "entry",
      entry: join(base, version, "node_modules/.bin/taube"),
      operation,
    });
    expect(events).toContainEqual({
      kind: "entry",
      entry: expect.stringContaining("/.staging-"),
      operation,
    });
  }
  expect(events.every((event) => event.kind === "entry")).toBe(true);
  expect(await readdir(join(dir, "pi5/auth"))).toEqual([]);
});

test("host setup recovers a dead worker's lock and unpublished package on explicit retry", async () => {
  const { check, base, version } = await npmFixture();
  const interrupted = await check(["--install"], {
    NODE_OPTIONS: inspectionOptions,
    FAKE_SETUP_ABORT: "1",
  });
  expect(interrupted).toMatchObject({
    code: 1,
    result: { setup: { status: "failed" } },
  });
  const abandoned = (await readdir(base)).find((name) =>
    name.startsWith(".staging-"),
  );
  expect(abandoned).toBeDefined();
  await expect(stat(join(base, version))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "installed" } },
  });
  expect((await readdir(base)).sort()).toEqual([`.setup-${version}`, version]);
  const stages = (await readFile(join(dir, "npm-calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)[2]);
  expect(stages).toHaveLength(2);
  expect(stages[0]).not.toBe(stages[1]);
});
