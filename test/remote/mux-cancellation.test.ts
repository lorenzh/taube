import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { muxProbeCommand } from "../../src/remote/mux-probe.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const root = resolve(import.meta.dir, "../..");

function firstChunk(child: { stdout: ReadableStream<Uint8Array> }) {
  const reader = child.stdout.getReader();
  return reader.read().then(({ value }) => {
    reader.releaseLock();
    return new TextDecoder().decode(value);
  });
}

test("channel EOF stops only its idle sessions watch receiver", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-mux-watch-"));
  function watch() {
    return Bun.spawn(
      [
        "node",
        join(root, "dist/cli.js"),
        "_mux-operation-v1",
        "sessions",
        "watch",
        "--all",
        "--output",
        "json",
      ],
      {
        env: { ...process.env, LOSOFT_TAUBE_HOME: home },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
  }
  const first = watch();
  const second = watch();
  try {
    for (const child of [first, second]) {
      child.stdin.write('""\n');
      child.stdin.flush();
      expect(await firstChunk(child)).toContain('"type":"snapshot"');
    }
    first.stdin.end();
    expect(await first.exited).not.toBe(0);
    expect(first.signalCode).toBe("SIGTERM");
    expect(second.exitCode).toBeNull();
    second.stdin.end();
    expect(await second.exited).not.toBe(0);
    expect(second.signalCode).toBe("SIGTERM");
  } finally {
    first.kill();
    second.kill();
    await Promise.all([first.exited, second.exited]);
    await rm(home, { recursive: true, force: true });
  }
});

test("channel EOF stops a continuously writing receiver with stdout still open", async () => {
  const module = pathToFileURL(join(root, "src/remote/mux-receiver.ts")).href;
  const child = Bun.spawn(
    [
      "node",
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
    import { muxPrompt, runMuxReceiver } from ${JSON.stringify(module)};
    await runMuxReceiver(["sessions"], async () => {
      process.stdout.write(JSON.stringify(muxPrompt()) + "\\n");
      setInterval(() => process.stdout.write("progress\\n"), 5);
      await new Promise(() => {});
    });
  `,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  try {
    child.stdin.write(`${JSON.stringify("one\ntwo")}\n`);
    child.stdin.flush();
    expect(await firstChunk(child)).toContain(JSON.stringify("one\ntwo"));
    expect(await firstChunk(child)).toContain("progress");
    child.stdin.end();
    expect(await child.exited).not.toBe(0);
    expect(child.signalCode).toBe("SIGTERM");
    expect(await new Response(child.stderr).text()).not.toContain("EPIPE");
  } finally {
    child.kill();
    await child.exited;
  }
});

test.skipIf(!Bun.which("setsid"))(
  "admitted shell probe exits on channel EOF and leaves another channel running",
  async () => {
    const command = muxProbeCommand("printf 'ready\\n'; exec /bin/sleep 30");
    const probe = () =>
      Bun.spawn(["/bin/sh", "-c", command], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    const first = probe();
    const second = probe();
    try {
      for (const child of [first, second]) {
        child.stdin.write('""\n');
        child.stdin.flush();
        expect(await firstChunk(child)).toBe("ready\n");
      }
      first.stdin.end();
      expect(await first.exited).not.toBe(0);
      expect(second.exitCode).toBeNull();
      second.stdin.end();
      expect(await second.exited).not.toBe(0);
    } finally {
      first.stdin.end();
      second.stdin.end();
      await Promise.all([first.exited, second.exited]);
    }
  },
);
