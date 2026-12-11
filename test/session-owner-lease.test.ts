import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as bootHistory from "../src/linux-boot.ts";
import { leasePath } from "../src/session-lease.ts";
import {
  currentOwner,
  initialSelection,
  ownerState,
  readCurrentSession,
  type StoredSession,
  sessionRecordPath,
} from "../src/sessions.ts";
import { pruneSessions } from "../src/sessions-prune.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

let home: string;
let previous: string | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-owner-lease-"));
  previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  await Promise.all(
    ["leases", "sessions"].map((name) =>
      mkdir(join(home, name), { mode: 0o700 }),
    ),
  );
});
afterEach(async () => {
  if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previous;
  await rm(home, { recursive: true, force: true });
});

async function seed(
  owner: StoredSession["owner"],
  startedAt = "2024-01-01T00:00:00.000Z",
) {
  const session: StoredSession["session"] = {
    id: randomUUID(),
    target: "test",
    cwd: home,
    dispatcher: "test",
    status: "running",
    startedAt,
    finishedAt: null,
    exitCode: null,
    permissionPending: true,
    acpSessionId: null,
    selection: initialSelection(),
  };
  const path = sessionRecordPath(session);
  await writeFile(path, JSON.stringify({ owner, session }));
  const lease = leasePath(session.id);
  if (owner?.lease) await writeFile(lease, "");
  return { path, lease, id: session.id };
}

async function stored(path: string) {
  return (JSON.parse(await readFile(path, "utf8")) as StoredSession).session;
}

test("foreign namespace follows lease renewal and expiry", async () => {
  const owner = {
    ...(await currentOwner()),
    pidNamespace: "pid:[foreign]",
    lease: true as const,
  };
  const { path, lease } = await seed(owner);
  expect(await ownerState(owner)).toBe("unknown");
  const expired = new Date(Math.floor(Date.now() / 1000) * 1000 - 91_000);
  await utimes(lease, expired, expired);
  const orphan = await readCurrentSession(path);
  expect(orphan).toMatchObject({
    status: "interrupted",
    exitCode: 130,
    finishedAt: expired.toISOString(),
    error: `Owner lost: no lease renewal since ${expired.toISOString()}.`,
    failure: { code: "owner_lost" },
  });
  expect(orphan.permissionPending).toBeUndefined();
  expect((await stored(path)).status).toBe("running");
  const renewed = new Date(Date.now() - 85_000);
  await utimes(lease, renewed, renewed);
  expect((await readCurrentSession(path, true)).status).toBe("running");
  await utimes(lease, expired, expired);
  expect(await readCurrentSession(path, true)).toEqual(orphan);
  expect(await stored(path)).toEqual(orphan);
});

test("unknown owner with a missing marked lease finishes now", async () => {
  const { path, lease } = await seed({ pid: 123, identity: null, lease: true });
  await rm(lease);
  const before = Date.now();
  const result = await readCurrentSession(path, true);
  expect(result.failure).toEqual({ code: "owner_lost" });
  expect(Date.parse(result.finishedAt ?? "")).toBeGreaterThanOrEqual(before);
  expect(Date.parse(result.finishedAt ?? "")).toBeLessThanOrEqual(Date.now());
  expect(await stored(path)).toEqual(result);
});

test.skipIf(process.platform !== "linux")(
  "live legacy owner and live owner with stale lease stay running",
  async () => {
    const owner = await currentOwner();
    expect(await ownerState(owner)).toBe("alive");
    for (const candidate of [owner, { ...owner, lease: true as const }]) {
      const { path, lease } = await seed(candidate);
      if (candidate.lease) await utimes(lease, 1, 1);
      expect((await readCurrentSession(path, true)).status).toBe("running");
      expect((await stored(path)).status).toBe("running");
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "dead owner before first renewal is persisted immediately and pruned after retention",
  async () => {
    const owner = {
      ...(await currentOwner()),
      pid: 2147483647,
      lease: true as const,
    };
    const started = new Date();
    const { path, lease, id } = await seed(owner, started.toISOString());
    const created = new Date(started.getTime() - 1000);
    await utimes(lease, created, created);
    expect(await ownerState(owner)).toBe("dead");
    expect((await readCurrentSession(path, true)).finishedAt).toBe(
      started.toISOString(),
    );
    expect(await stored(path)).toMatchObject({
      status: "interrupted",
      finishedAt: started.toISOString(),
      exitCode: 130,
    });
    const clock = spyOn(Date, "now").mockReturnValue(
      started.getTime() + 2 * 86400_000,
    );
    try {
      expect(
        await pruneSessions({
          olderThan: "1d",
          dispatcher: "test",
          apply: true,
        }),
      ).toMatchObject({
        selectedIds: [id],
        deletedCount: 1,
      });
    } finally {
      clock.mockRestore();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "recorded local boot proves a legacy orphan without force",
  async () => {
    const live = await currentOwner();
    const oldBoot = randomUUID();
    const owner = {
      ...live,
      pidNamespace: "pid:[old]",
      hostId: undefined,
      identity: `${oldBoot}:23`,
    };
    const { path } = await seed(owner);
    const recorded = spyOn(bootHistory, "recordedLocalBoot").mockResolvedValue(
      false,
    );
    try {
      expect((await readCurrentSession(path, true)).status).toBe("running");
      recorded.mockResolvedValue(true);
      expect((await readCurrentSession(path, true)).status).toBe("interrupted");
      expect(recorded).toHaveBeenCalledWith(
        oldBoot,
        live.identity?.split(":")[0],
      );
      expect((await stored(path)).failure).toEqual({ code: "owner_lost" });
    } finally {
      recorded.mockRestore();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "paused lock holder survives the reader timeout and death releases its lock",
  async () => {
    const { path, lease, id } = await seed({
      pid: 7,
      identity: null,
      lease: true,
    });
    await utimes(lease, 1, 1);
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import { withSessionLock } from "./src/session-lease.ts";
    await withSessionLock(process.argv[1], async () => {
      console.log("locked");
      await Bun.stdin.text();
    });
  `,
        id,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, LOSOFT_TAUBE_HOME: home },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    try {
      const ready = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value).trim()).toBe("locked");
      child.kill("SIGSTOP");
      const start = performance.now();
      expect((await readCurrentSession(path, true)).status).toBe("interrupted");
      expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
      expect((await stored(path)).status).toBe("running");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect((await readCurrentSession(path, true)).status).toBe("interrupted");
    expect((await stored(path)).failure).toEqual({ code: "owner_lost" });
  },
  scaled(15_000),
);
