import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchSessions } from "../../src/session-watch.ts";
import { listSessions, startSession } from "../../src/sessions.ts";
import { openTurnJournal } from "../../src/turn-journal.ts";
import { scaled } from "../fixtures/timeouts.ts";

let home: string;
let previous: string | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-activity-"));
  previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previous;
  await rm(home, { recursive: true, force: true });
});

const at = (ms: number) => new Date(ms).toISOString();
const fail = (error: unknown) => {
  throw error;
};

test("activity takes the maximum, piggybacks on cost and finish and starts fresh on resume", async () => {
  const run = await startSession("grok", home, null);
  const context = { used: 1, size: 10, cost: { amount: 1, currency: "USD" } };
  await run.attach("same");
  await run.reportContextWindow(context);
  expect((await listSessions())[0]).not.toHaveProperty("lastActivityAt");
  await run.observeTurn(at(2), at(2), fail);
  expect(run.observeTurn(at(2), undefined, fail)).toBeUndefined();
  for (const ms of [3, 5, 4, 1])
    expect(run.observeTurn(at(ms), undefined, fail)).toBeUndefined();
  expect((await listSessions())[0].lastActivityAt).toBe(at(2));
  await run.reportContextWindow({
    ...context,
    cost: { amount: 2, currency: "USD" },
  });
  expect((await listSessions())[0].lastActivityAt).toBe(at(5));
  run.observeTurn(at(7), undefined, fail);
  await run.observeTurn(at(1), at(1), fail);
  expect((await listSessions())[0]).toMatchObject({
    lastActivityAt: at(7),
    timing: { firstOutputAt: at(1) },
  });
  run.observeTurn(at(9), undefined, fail);
  await run.finish("completed", 0);
  expect(run.observeTurn(at(10), undefined, fail)).toBeUndefined();
  expect((await listSessions())[0].lastActivityAt).toBe(at(9));
  const resumed = await startSession("grok", home, null, undefined, {
    resumedFromSessionId: run.id,
  });
  await resumed.attach("same");
  await resumed.finish("completed", 0);
  expect(
    (await listSessions()).find((s) => s.id === resumed.id),
  ).not.toHaveProperty("lastActivityAt");
});

test("loss of ownership cancels pending activity and fences every subsequent write", async () => {
  const onFenced = mock(() => {});
  const run = await startSession("grok", home, null, undefined, { onFenced });
  await run.observeTurn(at(1), undefined, fail);
  const path = join(home, "sessions", `${run.id}.json`);
  const stored = JSON.parse(await readFile(path, "utf8"));
  stored.owner.pid++;
  const replacement = JSON.stringify(stored);
  await writeFile(path, replacement);
  const scheduled = spyOn(globalThis, "setTimeout");
  const cancelled = spyOn(globalThis, "clearTimeout");
  try {
    run.observeTurn(at(2), undefined, fail);
    const timer = scheduled.mock.results.at(-1)?.value;
    expect(timer).toBeDefined();
    await run.checkedWrite(async () => {
      throw new Error("lost owner wrote");
    });
    expect(onFenced).toHaveBeenCalledTimes(1);
    expect(cancelled).toHaveBeenCalledWith(timer);
    expect(run.observeTurn(at(3), undefined, fail)).toBeUndefined();
    await run.finish("completed", 0);
    expect(await readFile(path, "utf8")).toBe(replacement);
  } finally {
    scheduled.mockRestore();
    cancelled.mockRestore();
  }
});

test(
  "continuous watch coalesces activity alone and immediately publishes cost, progress and terminal changes",
  async () => {
    const run = await startSession("grok", home, null);
    const journal = await openTurnJournal(run.id);
    const context = { used: 1, size: 10 };
    await run.initializeCallerState();
    await run.reportContextWindow(context);
    const events = watchSessions({ dispatcher: null });
    try {
      expect((await events.next()).value).toMatchObject({ type: "snapshot" });
      await run.observeTurn(at(1), undefined, fail);
      const start = performance.now();
      expect((await events.next()).value).toMatchObject({
        type: "status",
        session: { lastActivityAt: at(1), eventWatermark: 0 },
      });
      // These writes change no other watch-visible detail.
      for (const ms of [2, 3]) {
        run.observeTurn(at(ms), undefined, fail);
        await run.updateTiming({ queueWaitMs: ms });
      }
      expect((await events.next()).value).toMatchObject({
        type: "status",
        session: { lastActivityAt: at(3), eventWatermark: 0 },
      });
      expect(performance.now() - start).toBeGreaterThanOrEqual(5_000);
      const cost = { amount: 0, currency: "credits" };
      run.observeTurn(at(4), undefined, fail);
      await run.reportContextWindow({ ...context, cost });
      expect((await events.next()).value).toMatchObject({
        type: "status",
        session: { lastActivityAt: at(4), contextWindow: { cost } },
      });
      const progress = { phase: "reading", at: at(6) };
      const seq = await journal.callerEvent({ type: "progress", ...progress });
      run.observeTurn(at(5), undefined, fail);
      await run.setProgress(progress, seq);
      expect((await events.next()).value).toMatchObject({
        type: "progress",
        seq,
      });
      expect((await events.next()).value).toMatchObject({
        type: "status",
        session: { lastActivityAt: at(5), eventWatermark: seq },
      });
      run.observeTurn(at(7), undefined, fail);
      await run.finish("completed", 0);
      expect((await events.next()).value).toMatchObject({
        type: "status",
        session: { lastActivityAt: at(7), status: "completed" },
      });
    } finally {
      await events.return();
      await journal.close("completed");
    }
  },
  scaled(12_000),
);
