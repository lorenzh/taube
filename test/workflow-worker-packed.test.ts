import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { unpackCli } from "./fixtures/packed-cli.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

test(
  "packed Node worker enforces startup, execution, cancellation and V8 heap bounds",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "workflow-worker-"));
    try {
      const entry = join(
        dirname(await unpackCli(dir)),
        "workflow-evaluator.js",
      );
      await symlink(
        resolve(import.meta.dir, "../node_modules"),
        join(dir, "package/node_modules"),
        "dir",
      );
      const fixtures = join(import.meta.dir, "fixtures");
      for (const mode of [
        "dynamic-restart",
        "stale-start",
        "queue",
        "heap",
        "heap-override",
        "startup-death",
        "startup-stall",
        "handshake-stall",
        "signal",
        "startup-signal",
      ]) {
        const cwd = join(dir, mode);
        await mkdir(cwd);
        const child = Bun.spawnSync(
          [
            process.env.TAUBE_TEST_NODE ?? "node",
            ...(mode === "heap-override" ? ["--max-old-space-size=320"] : []),
            "--require",
            join(fixtures, "workflow-worker-barrier.cjs"),
            join(fixtures, "packed-workflow-evaluator.mjs"),
            entry,
          ],
          {
            cwd,
            timeout: scaled(25000),
            env: {
              ...process.env,
              WORKER_FIXTURE_MODE: mode,
            },
          },
        );
        expect(child.exitCode, `${mode} ${child.stderr.toString()}`).toBe(0);
        expect(child.stdout.toString()).toContain(mode);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  scaled(150000),
);
