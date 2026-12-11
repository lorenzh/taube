import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchSessions } from "../src/session-watch.ts";
import { startSession } from "../src/sessions.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

let home: string;
let previousHome: string | undefined;
let abort: AbortController;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-watch-"));
  previousHome = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  abort = new AbortController();
});
afterEach(async () => {
  abort.abort();
  if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

test("a watcher observes new sessions and pending changes between reads", async () => {
  const events = watchSessions({ dispatcher: "mine", signal: abort.signal });
  expect((await events.next()).value).toEqual({
    type: "snapshot",
    sessions: [],
  });
  expect(await readdir(home)).toEqual([]);
  await startSession("codex", home, "other");
  const mine = await startSession("codex", home, "mine");
  expect((await events.next()).value).toMatchObject({
    type: "status",
    session: { id: mine.id, status: "running" },
  });
  await mine.attach("acp-123");
  expect((await events.next()).value).toMatchObject({
    type: "status",
    session: { id: mine.id, status: "running", acpSessionId: "acp-123" },
  });
  await mine.finish("completed", 0);
  expect((await events.next()).value).toMatchObject({
    type: "status",
    session: { id: mine.id, status: "completed", acpSessionId: "acp-123" },
  });
  const pending = events.next();
  abort.abort();
  expect((await pending).done).toBe(true);
});

test("watch emits status when permissionPending is set and cleared", async () => {
  const mine = await startSession("codex", home, "mine");
  const events = watchSessions({ dispatcher: "mine", signal: abort.signal });
  try {
    expect((await events.next()).value).toMatchObject({ type: "snapshot" });
    await mine.setPermissionPending(true);
    expect((await events.next()).value).toMatchObject({
      type: "status",
      session: { id: mine.id, status: "running", permissionPending: true },
    });
    await mine.setPermissionPending(false);
    const cleared = (await events.next()).value;
    expect(cleared).toMatchObject({
      type: "status",
      session: { id: mine.id, status: "running" },
    });
    expect(cleared).not.toHaveProperty("session.permissionPending");
  } finally {
    await events.return();
  }
});

test("watch polls a readable store when it cannot register for notifications", async () => {
  const mine = await startSession("grok", ".", "mine");
  const denied = spyOn(fs, "watch").mockImplementation(() => {
    throw Object.assign(new Error("Watch registration denied"), {
      code: "EACCES",
    });
  });
  const events = watchSessions({ dispatcher: "mine", signal: abort.signal });
  try {
    expect((await events.next()).value).toMatchObject({
      type: "snapshot",
      sessions: [{ id: mine.id, status: "running" }],
    });
    expect(denied).toHaveBeenCalled();
    const update = events.next();
    await mine.finish("completed", 0);
    expect((await update).value).toMatchObject({
      type: "status",
      session: { id: mine.id, status: "completed" },
    });
  } finally {
    denied.mockRestore();
    await events.return();
  }
});

test("a running session can enter a finished-only watch", async () => {
  const mine = await startSession("codex", home, "mine");
  const foreign = await startSession("codex", home, "other");
  const events = watchSessions({
    dispatcher: "mine",
    status: "finished",
    signal: abort.signal,
  });
  expect((await events.next()).value).toEqual({
    type: "snapshot",
    sessions: [],
  });
  await foreign.finish("failed", 1);
  await mine.finish("failed", 1);
  expect((await events.next()).value).toMatchObject({
    type: "status",
    session: { id: mine.id, status: "failed", exitCode: 1 },
  });
  await events.return();
});

test("once returns a known terminal outcome, rejects impossible matches and respects scope", async () => {
  const mine = await startSession("grok", home, "mine");
  await mine.finish("interrupted", 130);
  const options = {
    dispatcher: "mine",
    once: true,
    id: mine.id,
    signal: abort.signal,
  };
  const events = watchSessions({ ...options, status: "finished" });
  expect((await events.next()).value).toMatchObject({
    type: "status",
    session: { id: mine.id, status: "interrupted" },
  });
  expect((await events.next()).done).toBe(true);
  await expect(
    watchSessions({ ...options, status: "completed" }).next(),
  ).rejects.toThrow("cannot match");
  await expect(
    watchSessions({ ...options, dispatcher: "other" }).next(),
  ).rejects.toThrow("not found in the selected scope");
  await expect(
    watchSessions({ ...options, id: "missing" }).next(),
  ).rejects.toThrow("not found in the selected scope");
});

test(
  "a watcher detects a killed owner without a filesystem notification",
  async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import { startSession } from "./src/sessions.ts";
    await startSession("grok", ".", "child");
    console.log("ready");
    setInterval(() => {}, 60_000);
  `,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, LOSOFT_TAUBE_HOME: home },
        stdout: "pipe",
      },
    );
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe(
        "ready",
      );
      reader.releaseLock();
      const events = watchSessions({ dispatcher: null, signal: abort.signal });
      expect((await events.next()).value).toMatchObject({
        type: "snapshot",
        sessions: [{ dispatcher: "child", status: "running" }],
      });
      child.kill("SIGKILL");
      await child.exited;
      expect((await events.next()).value).toMatchObject({
        type: "status",
        session: { dispatcher: "child", status: "interrupted" },
      });
      await events.return();
    } finally {
      child.kill();
      await child.exited;
    }
  },
  scaled(15_000),
);

test("replaces a monitor snapshot when a terminal record disappears", async () => {
  const flight = await startSession("codex", home, "mine");
  await flight.finish("completed", 0);
  const events = watchSessions({ dispatcher: "mine", signal: abort.signal });
  try {
    expect((await events.next()).value).toMatchObject({
      type: "snapshot",
      sessions: [{ id: flight.id }],
    });
    await rm(join(home, "sessions", `${flight.id}.json`));
    expect((await events.next()).value).toEqual({
      type: "snapshot",
      sessions: [],
    });
  } finally {
    await events.return();
  }
});
