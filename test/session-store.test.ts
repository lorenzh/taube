import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listSessions,
  readCurrentSession,
  startSession,
} from "../src/sessions.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const { mkdtemp, readFile, rm, stat, writeFile } = fs;

test(
  "concurrent processes leave one named record even when the winner exits before finishing",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "taube-named-store-"));
    const previous = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    const launch = () =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `
      import { startSession } from "./src/sessions.ts";
      try {
        await startSession("grok", ".", null, undefined, {requestId: "job"});
        process.exit(23);
      } catch (error) {
        if (!error.message.includes("already exists")) throw error;
        process.exit(17);
      }
    `,
        ],
        {
          cwd: join(import.meta.dir, ".."),
          env: { ...process.env, LOSOFT_TAUBE_HOME: home },
          stderr: "inherit",
          timeout: scaled(5000),
        },
      ).exited;
    try {
      const attempts = await Promise.all(Array.from({ length: 6 }, launch));
      expect(attempts.sort()).toEqual([17, 17, 17, 17, 17, 23]);
      const history = await listSessions();
      expect(history).toEqual([
        expect.objectContaining({
          requestId: "job",
          dispatcher: null,
          status: "interrupted",
        }),
      ]);
      expect(await Promise.all([launch(), launch()])).toEqual([17, 17]);
      expect(await listSessions()).toEqual(history);
      expect((await fs.readdir(join(home, "leases"))).sort()).toEqual([
        history[0].id,
        `${history[0].id}.lock`,
      ]);
    } finally {
      if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  },
  scaled(15_000),
);

test("session updates retain the ACP ID, selection, context and outcome under concurrent writes", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-store-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    expect(await listSessions()).toEqual([]);
    const handle = await startSession("grok", home, null);
    await Promise.all([
      handle.attach("agent-session"),
      handle.reportContextWindow({ used: 5, size: 100 }),
      handle.confirm({ model: "adapter-default", effort: null }),
      handle.reportContextWindow({ used: 0, size: 200 }),
      handle.finish("failed", 6, {
        error: `\u001b]0;${"window title ".repeat(100)}\u001b\\\u001b]0;another title\u0007\u001b[31mAdapter failed\u001b[0m\r\n\tDetails\u0000 ${"x".repeat(2000)} Available models: alpha, beta`,
        failure: {
          code: "permission_required",
          toolKind: "edit",
        },
      }),
      handle.reportContextWindow({ used: 20, size: 200 }),
    ]);
    expect(await listSessions()).toEqual([
      expect.objectContaining({
        id: handle.id,
        acpSessionId: "agent-session",
        contextWindow: { used: 0, size: 200 },
        selection: {
          requested: { model: null, effort: null },
          confirmedAt: expect.any(String),
          confirmed: { model: "adapter-default", effort: null },
        },
        status: "failed",
        exitCode: 6,
        error: `Adapter failed Details ${"x".repeat(488)} … ${"x".repeat(480)} Available models: alpha, beta`,
        failure: { code: "permission_required", toolKind: "edit" },
      }),
    ]);
    const path = join(home, "sessions", `${handle.id}.json`);
    const old = JSON.parse(await readFile(path, "utf8"));
    delete old.session.selection;
    delete old.session.contextWindow;
    delete old.session.failure;
    delete old.session.error;
    const contents = JSON.stringify(old);
    await writeFile(path, contents);
    expect((await listSessions())[0]).toEqual({
      ...old.session,
      selection: {
        requested: { model: null, effort: null },
        confirmed: { model: null, effort: null },
      },
    });
    expect(await readFile(path, "utf8")).toBe(contents);
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o077).toBe(0);
      expect((await stat(join(home, "sessions"))).mode & 0o077).toBe(0);
    }
    old.session.error = null;
    await writeFile(path, JSON.stringify(old));
    expect((await listSessions())[0]?.error).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("cost stays with one run and identical usage reports skip the write", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-cost-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const context = { used: 0, size: 128 };
    const cost = { amount: 0, currency: "credits" };
    const first = await startSession("grok", home, null);
    await first.attach("agent-session");
    await first.reportContextWindow(context);
    await first.reportContextWindow({ ...context, cost });
    expect(
      first.reportContextWindow({ ...context, cost: { ...cost } }),
    ).toBeUndefined();
    expect(
      first.reportContextWindow({ ...context, cost: null }),
    ).toBeUndefined();
    expect(first.reportContextWindow(context)).toBeUndefined();
    await first.finish("completed", 0);

    const second = await startSession("grok", home, null);
    await second.attach("agent-session");
    await second.reportContextWindow(context);
    await second.finish("completed", 0);
    const sessions = await listSessions();
    expect(sessions.find(({ id }) => id === first.id)?.contextWindow).toEqual({
      ...context,
      cost,
    });
    expect(
      JSON.stringify(
        sessions.find(({ id }) => id === second.id)?.contextWindow,
      ),
    ).toBe('{"used":0,"size":128}');
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("a session error keeps its start and end only beyond the limit", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-error-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const saved = async (error: string) => {
      const handle = await startSession("grok", home, null);
      await handle.finish("failed", 1, { error });
      const sessions = await listSessions();
      return sessions.find(({ id }) => id === handle.id)?.error;
    };
    const exact = `${"a".repeat(1000)} models: ${"b".repeat(15)}`;
    expect(exact).toHaveLength(1024);
    expect(await saved(exact)).toBe(exact);
    const long = await saved(`start ${"a".repeat(3000)} models: one, two`);
    expect(long).toHaveLength(1024);
    expect(long).toStartWith("start aaa");
    expect(long).toContain("a … a");
    expect(long).toEndWith("aaa models: one, two");
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "PID reuse requires comparable owner and observer metadata",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "taube-owner-view-"));
    const previous = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    try {
      const handle = await startSession("grok", ".", "mine");
      const path = join(home, "sessions", `${handle.id}.json`);
      const data = JSON.parse(await readFile(path, "utf8"));
      const { owner } = data;
      const [boot, start] = owner.identity.split(":");
      const previousIdentity = `${randomUUID()}:1234`;
      const reused = { ...owner, identity: `${boot}:${BigInt(start) + 1n}` };
      for (const [candidate, expected] of [
        [owner, "running"],
        [reused, "interrupted"],
        [{ ...reused, pidNamespace: "pid:[other]" }, "running"],
        [{ ...reused, timeNamespace: "time:[other]" }, "running"],
        [
          { ...reused, hostId: undefined, identity: previousIdentity },
          "running",
        ],
        [
          { ...owner, hostId: "foreign-host", identity: previousIdentity },
          "running",
        ],
        ...(owner.hostId
          ? ([
              [
                {
                  ...owner,
                  identity: previousIdentity,
                  pidNamespace: "pid:[old]",
                },
                "interrupted",
              ],
            ] as const)
          : []),
        [{ ...reused, identity: `${boot}:unknown` }, "running"],
        [{ pid: owner.pid, identity: reused.identity }, "running"],
        [{ pid: 2147483647, identity: null }, "running"],
        [undefined, "running"],
      ] as const) {
        const contents = JSON.stringify({ ...data, owner: candidate });
        await writeFile(path, contents);
        expect((await listSessions())[0]).toMatchObject({
          status: expected,
          finishedAt: expected === "running" ? null : expect.any(String),
          exitCode: expected === "running" ? null : 130,
        });
        expect(await readFile(path, "utf8")).toBe(contents);
      }
    } finally {
      if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("the worker's finish wins when it exits during an observer's first read", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-store-finish-"));
  const id = crypto.randomUUID();
  const path = join(home, "sessions", `${id}.json`);
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { startSession } from "./src/sessions.ts";
    const worker = await startSession("grok", ".", "mine", process.argv[1]);
    console.log("ready");
    await Bun.stdin.text();
    await worker.finish("failed", 9);
  `,
      id,
    ],
    {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, LOSOFT_TAUBE_HOME: home },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      timeout: scaled(5000),
    },
  );
  try {
    expect(
      new TextDecoder()
        .decode((await child.stdout.getReader().read()).value)
        .trim(),
    ).toBe("ready");
    const running = await readFile(path, "utf8");
    // Delay the first read result until the owner has published its outcome and exited.
    const textFiles: {
      readFile(path: string, encoding: "utf8"): Promise<string>;
    } = fs;
    const firstRead = spyOn(textFiles, "readFile").mockImplementationOnce(
      async () => {
        child.stdin.end();
        expect(await child.exited).toBe(0);
        return running;
      },
    );
    try {
      expect(await readCurrentSession(path)).toMatchObject({
        id,
        status: "failed",
        exitCode: 9,
        finishedAt: expect.any(String),
      });
      expect(JSON.parse(await readFile(path, "utf8")).session.status).toBe(
        "failed",
      );
    } finally {
      firstRead.mockRestore();
    }
  } finally {
    child.kill();
    await child.exited;
    await rm(home, { recursive: true, force: true });
  }
});
