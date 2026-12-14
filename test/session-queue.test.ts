import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leasePath, withSessionLock } from "../src/session-lease.ts";
import {
  enterQueue,
  forceRelease,
  reserveQueueSequences,
  sessionLimits,
} from "../src/session-queue.ts";
import {
  listSessions,
  type StoredSession,
  sessionRecordPath,
  startSession,
} from "../src/sessions.ts";
import { pruneSessions } from "../src/sessions-prune.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const original = process.env.LOSOFT_TAUBE_HOME;
let home: string, slot: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-slots-"));
  process.env.LOSOFT_TAUBE_HOME = home;
  slot = join(home, "slots/local/global/0");
});
afterEach(async () => {
  setSystemTime();
  if (original === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = original;
  await rm(home, { recursive: true, force: true });
});
async function config(value: object) {
  await writeFile(join(home, "config.json"), JSON.stringify(value));
}
async function register(key = "agent", timeout = 3000, reservedSeq?: number) {
  const record = await startSession(key, home, null, undefined, {
    queued: true,
  });
  const limits = await sessionLimits({ id: key, launcher: key }, timeout);
  if (!limits) throw new Error("Missing test limit.");
  const queue = await enterQueue(record.id, record.owner, limits, reservedSeq);
  return {
    record,
    queue,
    wait: () => queue.wait(new AbortController().signal),
    async close() {
      await record.finish("completed", 0);
      await queue.close();
    },
  };
}
async function stored(id: string): Promise<StoredSession> {
  return Bun.file(sessionRecordPath({ id, dispatcher: null })).json();
}
async function foreign(id: string, stale: boolean, legacy = false) {
  const record = await stored(id);
  if (!record.owner) throw new Error("Missing test owner.");
  record.owner = {
    ...record.owner,
    pidNamespace: "foreign",
    lease: legacy ? undefined : true,
  };
  await writeFile(sessionRecordPath(record.session), JSON.stringify(record));
  const time = stale ? new Date(0) : new Date();
  await utimes(leasePath(id), time, time);
}
test("same-millisecond tickets use sequence order and bypass a saturated target", async () => {
  await config({ maxSessions: 2, maxSessionsPerTarget: { agent: 1 } });
  setSystemTime(new Date());
  const a = await register(),
    b = await register(),
    c = await register("other");
  setSystemTime();
  expect((await stored(a.record.id)).session.startedAt).toBe(
    (await stored(b.record.id)).session.startedAt,
  );
  expect((await readdir(join(home, "queue/local"))).sort()).toEqual(
    [a, b, c].map(
      (r, i) => `${String(i + 1).padStart(15, "0")}-${r.record.id}.json`,
    ),
  );
  const later = b.wait();
  await a.wait();
  await a.record.admitted();
  await c.wait();
  await c.record.admitted();
  expect((await Bun.file(slot).json()).sessionId).toBe(a.record.id);
  expect(
    await Bun.file(join(home, "slots/local/target-agent/1")).exists(),
  ).toBe(false);
  await a.close();
  await later;
  await b.close();
  await c.close();
});
test("slotless live legacy runner counts; unknown legacy and queued records do not", async () => {
  await config({ maxSessions: 1 });
  const legacy = await startSession("agent", home, null);
  const raw = await stored(legacy.id);
  delete raw.owner?.lease;
  await writeFile(sessionRecordPath(raw.session), JSON.stringify(raw));
  const first = await register("agent", 50),
    second = await register();
  await expect(first.wait()).rejects.toThrow("Queue timeout after 50 ms.");
  await first.close();
  await foreign(legacy.id, false, true);
  await second.wait();
  await second.close();
  await legacy.finish("completed", 0);
});
test("a queued session that is no longer queued is fenced before it takes a slot", async () => {
  await config({ maxSessions: 1 });
  const fenced = await register();
  await fenced.record.finish("interrupted", 130);
  await expect(fenced.wait()).rejects.toThrow(
    "Session fenced before slot acquisition.",
  );
  await fenced.queue.close();
  expect(await Bun.file(slot).exists()).toBe(false);
});
test("renewed lease prevents reclamation; stale queued owner is persisted before reuse", async () => {
  await config({ maxSessions: 1 });
  const old = await register(),
    next = await register("agent", 80);
  await old.wait();
  await foreign(old.record.id, false);
  await expect(next.wait()).rejects.toThrow("Queue timeout");
  await foreign(old.record.id, true);
  expect(
    (await listSessions()).find((s) => s.id === old.record.id)?.failure?.code,
  ).toBe("owner_lost");
  await next.wait();
  expect((await stored(old.record.id)).session.failure?.code).toBe(
    "owner_lost",
  );
  expect((await Bun.file(slot).json()).sessionId).toBe(next.record.id);
  await old.close();
  await next.close();
});
test("reclamation re-reads adapter marker after waiting on orphan fence", async () => {
  await config({ maxSessions: 1 });
  const old = await register(),
    next = await register("agent", 200);
  await old.wait();
  await foreign(old.record.id, true);
  let waiting: Promise<void> | undefined;
  await withSessionLock(old.record.id, async () => {
    waiting = next.wait();
    void waiting.catch(() => {});
    await Bun.sleep(100);
    await old.queue.mark("starting");
  });
  if (!waiting) throw new Error("Waiter did not start.");
  await expect(waiting).rejects.toThrow("Queue timeout");
  expect((await stored(old.record.id)).session.failure?.code).toBe(
    "owner_lost",
  );
  expect((await Bun.file(slot).json()).adapter).toBe("starting");
  await forceRelease(
    sessionRecordPath({ id: old.record.id, dispatcher: null }),
    old.record.id,
  );
  await next.wait();
  await old.close();
  await next.close();
});
test("terminal adapter in live group or foreign namespace retains capacity", async () => {
  await config({ maxSessions: 1 });
  const old = await register(),
    next = await register("agent", 60);
  await old.wait();
  await old.record.finish("failed", 1);
  const child = Bun.spawn(["sleep", "30"], { detached: true });
  try {
    await old.queue.mark({ pid: child.pid, pgid: child.pid });
    await expect(next.wait()).rejects.toThrow("Queue timeout");
  } finally {
    child.kill();
    await child.exited;
  }
  const occupant = await Bun.file(slot).json();
  occupant.owner.pidNamespace = "foreign";
  await writeFile(slot, JSON.stringify(occupant));
  await expect(next.wait()).rejects.toThrow("Queue timeout");
  await forceRelease(
    sessionRecordPath({ id: old.record.id, dispatcher: null }),
    old.record.id,
  );
  await next.wait();
  await next.close();
  await old.close();
});
test.each(["completed", "failed", "interrupted"] as const)(
  "prune retains %s record, lease and lock while named by a slot",
  async (status) => {
    await config({ maxSessions: 1 });
    const old = await register();
    await old.wait();
    await old.record.finish(status, 1);
    const raw = await stored(old.record.id);
    raw.session.startedAt = raw.session.finishedAt = "2000-01-01T00:00:00.000Z";
    await writeFile(sessionRecordPath(raw.session), JSON.stringify(raw));
    const lease = leasePath(old.record.id);
    await writeFile(lease, "");
    for (const apply of [false, true]) {
      const result = await pruneSessions({
        olderThan: "1d",
        dispatcher: null,
        apply,
      });
      expect(result.keptSessions).toEqual([
        { sessionId: old.record.id, reason: "slot" },
      ]);
      expect(await Bun.file(lease).exists()).toBe(true);
      expect(await Bun.file(`${lease}.lock`).exists()).toBe(true);
      expect((await stored(old.record.id)).session.status).toBe(status);
    }
    await old.queue.close();
  },
);

test("limits resolve typed, target and registry IDs and validate timeout overrides", async () => {
  const target = {
    typedId: "alias",
    id: "agent",
    registryId: "agent-acp",
    launcher: "fixture",
  };
  for (const [entries, key] of [
    [{ alias: 1, agent: 2, "agent-acp": 3 }, "alias"],
    [{ agent: 2, "agent-acp": 3 }, "agent"],
    [{ "agent-acp": 3 }, "agent-acp"],
  ] as const) {
    await config({ maxSessionsPerTarget: entries, queueTimeoutMs: 30 });
    expect(await sessionLimits(target)).toMatchObject({ key, timeout: 30 });
    expect(await sessionLimits(target, 45)).toMatchObject({ key, timeout: 45 });
  }
  for (const invalid of [
    { maxSessions: 0 },
    { queueTimeoutMs: -1 },
    { maxSessionsPerTarget: { agent: 1.5 } },
  ]) {
    await config(invalid);
    await expect(sessionLimits(target)).rejects.toThrow("positive integer");
  }
  await config({});
  expect(await sessionLimits(target)).toBeUndefined();
});

test("Configuration guide and skill define queued sessions, queued messages and timeouts", async () => {
  const docs = join(import.meta.dir, "../plugins/taube/skills/taube-docs");
  for (const guide of ["SKILL.md", "references/configuration.md"]) {
    const text = (await Bun.file(join(docs, guide)).text()).toLowerCase();
    for (const term of [
      "queued session",
      "queued message",
      "maxsessions",
      "maxsessionspertarget",
      "queuetimeoutms",
      "--queue-timeout-ms",
    ])
      expect(text).toContain(term);
  }
});

test("reserved sequences allow gaps and preserve order across reversed worker registration", async () => {
  await config({ maxSessions: 1, maxSessionsPerTarget: { agent: 2 } });
  setSystemTime(new Date());
  const first = await reserveQueueSequences(3);
  const later = await register("agent", 3000, first + 2);
  const earlier = await register("agent", 3000, first);
  expect((await stored(later.record.id)).session.queuedAt).toBe(
    (await stored(earlier.record.id)).session.queuedAt,
  );
  setSystemTime();
  const single = await register();
  expect(
    (await readdir(join(home, "queue/local")))
      .sort()
      .map((name) => Number(name.slice(0, 15))),
  ).toEqual([first, first + 2, first + 3]);
  const waiting = later.wait();
  await earlier.wait();
  expect((await Bun.file(slot).json()).sessionId).toBe(earlier.record.id);
  await earlier.close();
  await waiting;
  await later.close();
  await single.close();
});
