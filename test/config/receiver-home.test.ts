import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  receiverHomeId,
  validReceiverHomeId,
} from "../../src/config/receiver-home.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

const module = resolve(import.meta.dir, "../../src/config/receiver-home.ts");
let home: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "taube-identity-")));
});

afterEach(() => rm(home, { recursive: true, force: true }));

// Separate processes are the only way to contend for the bootstrap lock, so
// each probe runs the provisioning path in its own interpreter.
function probe() {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { receiverHomeId } = await import(${JSON.stringify(module)});
       process.stdout.write(await receiverHomeId(true));`,
    ],
    {
      env: { ...process.env, LOSOFT_TAUBE_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return (async () => {
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, err).toBe(0);
    return out;
  })();
}

test("concurrent first probes publish exactly one receiver identity", async () => {
  const ids = await Promise.all(Array.from({ length: 6 }, probe));
  expect(new Set(ids).size).toBe(1);
  const [id] = ids;
  expect(validReceiverHomeId(id)).toBe(true);
  const directory = join(home, "receiver-identity");
  expect((await readdir(directory)).sort()).toEqual([
    "complete.json",
    "identity.json",
    "intent.json",
  ]);
  for (const file of await readdir(directory))
    expect(JSON.parse(await readFile(join(directory, file), "utf8"))).toBe(id);
  // A later non-provisioning read returns the same published identity.
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    expect(await receiverHomeId()).toBe(id);
  } finally {
    process.env.LOSOFT_TAUBE_HOME = undefined;
  }
});
