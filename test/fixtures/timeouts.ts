import { setDefaultTimeout } from "bun:test";

// Slow hosts raise every scaled test timeout with one factor, for example
// TAUBE_TEST_TIMEOUT_SCALE=4 on a Raspberry Pi.
function readScale() {
  const raw = process.env.TAUBE_TEST_TIMEOUT_SCALE;
  if (raw === undefined || raw === "") return 1;
  const scale = Number(raw);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error(
      `TAUBE_TEST_TIMEOUT_SCALE must be a positive number, got ${JSON.stringify(raw)}`,
    );
  }
  return scale;
}

export const timeoutScale = readScale();

export function scaled(ms: number) {
  return Math.ceil(ms * timeoutScale);
}

// Bun's default of 5 s is too short for tests that spawn the CLI.
export const cliTestTimeoutMs = scaled(30_000);

// Bun reads no test timeout from bunfig.toml and resets the default for each
// test file, so every file that spawns processes calls this after its imports.
export function useCliTestTimeout() {
  setDefaultTimeout(cliTestTimeoutMs);
}

// Sandboxes can deny listening sockets. Returns the reason, or undefined when
// a loopback server can start. Other listen errors are left for the tests.
export function loopbackListenDenied() {
  try {
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(""),
    }).stop(true);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "EPERM" || code === "EACCES") {
      return `listening on 127.0.0.1 is denied (${code})`;
    }
  }
  return undefined;
}
