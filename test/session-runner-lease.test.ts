import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leasePath } from "../src/session-lease.ts";
import {
  listSessions,
  persistOrphan,
  sessionRecordPath,
  startSession,
} from "../src/sessions.ts";

let home: string;
let previousHome: string | undefined;
beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), "taube-runner-lease-"));
  previousHome = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previousHome;
  await fs.rm(home, { recursive: true, force: true });
});

test("registration creates the lease before publishing the running record", async () => {
  const id = crypto.randomUUID();
  const rename = fs.rename;
  const publish = spyOn(fs, "rename").mockImplementationOnce(
    async (from, to) => {
      expect(await fs.stat(leasePath(id))).toBeDefined();
      expect(await listSessions()).toEqual([]);
      await rename(from, to);
    },
  );
  try {
    const handle = await startSession("grok", ".", null, id);
    expect(publish).toHaveBeenCalled();
    const [session] = await listSessions();
    expect(session.status).toBe("running");
    const { owner } = JSON.parse(
      await fs.readFile(sessionRecordPath(session), "utf8"),
    );
    expect(owner.lease).toBe(true);
    await handle.finish("completed", 0);
    expect(await Bun.file(leasePath(id)).exists()).toBe(false);
  } finally {
    publish.mockRestore();
  }
});

test.each([false, true])(
  "session renews its lease every 15 seconds without fencing (queued=%s)",
  async (queued) => {
    const onFenced = mock(() => {});
    const timer = spyOn(globalThis, "setInterval");
    try {
      const handle = await startSession("grok", ".", null, undefined, {
        queued,
        onFenced,
      });
      const [tick, interval] = timer.mock.lastCall ?? [];
      expect(interval).toBe(15_000);
      const lease = leasePath(handle.id);
      await fs.utimes(lease, new Date(0), new Date(0));
      await (tick as () => Promise<void>)();
      expect((await fs.stat(lease)).mtimeMs).toBeGreaterThan(
        Date.now() - 90_000,
      );
      expect(onFenced).not.toHaveBeenCalled();
      await handle.finish("completed", 0);
    } finally {
      timer.mockRestore();
    }
  },
);

test("an owner_lost commit fences a delayed runner write and all following snapshots", async () => {
  const onFenced = mock(() => {});
  const handle = await startSession("grok", ".", null, undefined, { onFenced });
  const [session] = await listSessions();
  const path = sessionRecordPath(session);
  const stored = JSON.parse(await fs.readFile(path, "utf8"));
  stored.owner.pidNamespace = "foreign";
  await fs.writeFile(path, JSON.stringify(stored));
  await fs.utimes(leasePath(handle.id), new Date(0), new Date(0));

  // Queue runner writes while the orphan writer holds the lock at publication.
  let writes: Promise<unknown> | undefined;
  const rename = fs.rename;
  const publish = spyOn(fs, "rename").mockImplementationOnce(
    async (from, to) => {
      writes = Promise.all([
        handle.attach("late"),
        handle.finish("completed", 0),
      ]);
      await rename(from, to);
    },
  );
  try {
    await persistOrphan(path, handle.id);
    expect(writes).toBeDefined();
    await writes;
    expect(onFenced).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await fs.readFile(path, "utf8")).session).toMatchObject({
      status: "interrupted",
      failure: { code: "owner_lost" },
      acpSessionId: null,
    });
  } finally {
    publish.mockRestore();
  }
});

test("a runner is fenced after its request path is removed or reused", async () => {
  for (const replace of [false, true]) {
    const onFenced = mock(() => {});
    const requestId = String(replace);
    const handle = await startSession("grok", ".", null, undefined, {
      onFenced,
      requestId,
    });
    const path = sessionRecordPath({
      id: handle.id,
      dispatcher: null,
      requestId,
    });
    await fs.unlink(path);
    await fs.unlink(leasePath(handle.id));
    // A waiter can still hold the old lock when the request path is reused.
    // Keep it for this case so the runner must check the ID under lock.
    if (!replace) await fs.unlink(`${leasePath(handle.id)}.lock`);
    const replacement = replace
      ? await startSession("grok", ".", null, undefined, { requestId })
      : undefined;
    const before = replacement && (await fs.readFile(path, "utf8"));
    await handle.finish("completed", 0);
    expect(onFenced).toHaveBeenCalledTimes(1);
    expect(await Bun.file(`${leasePath(handle.id)}.lock`).exists()).toBe(
      replace,
    );
    if (replacement) {
      expect(before).toBe(await fs.readFile(path, "utf8"));
      await replacement.finish("completed", 0);
    } else {
      expect(await Bun.file(path).exists()).toBe(false);
    }
  }
});
