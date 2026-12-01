import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSessions, startSession } from "../src/sessions.ts";

test("session updates retain the ACP ID and outcome under concurrent writes", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-store-"));
  const previous = process.env.LOSOFT_TABE_HOME;
  process.env.LOSOFT_TABE_HOME = home;
  try {
    expect(await listSessions()).toEqual([]);
    const handle = await startSession("grok", home, null);
    await Promise.all([
      handle.attach("agent-session"),
      handle.finish("failed", 6),
    ]);
    expect(await listSessions()).toEqual([
      expect.objectContaining({
        id: handle.id,
        acpSessionId: "agent-session",
        status: "failed",
        exitCode: 6,
      }),
    ]);
    const path = join(home, "sessions", `${handle.id}.json`);
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o077).toBe(0);
      expect((await stat(join(home, "sessions"))).mode & 0o077).toBe(0);
    }
    if (process.platform === "linux") {
      const record = JSON.parse(await readFile(path, "utf8"));
      if (record.owner.identity) {
        // Simulate the same PID being assigned to an unrelated process.
        record.owner.identity = "previous boot:1234";
        Object.assign(record.session, {
          status: "running",
          finishedAt: null,
          exitCode: null,
        });
        await writeFile(path, JSON.stringify(record));
        expect(await listSessions()).toEqual([
          expect.objectContaining({
            status: "interrupted",
            finishedAt: null,
            exitCode: null,
          }),
        ]);
        expect(JSON.parse(await readFile(path, "utf8")).session.status).toBe(
          "interrupted",
        );
      }
    }
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TABE_HOME;
    else process.env.LOSOFT_TABE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
