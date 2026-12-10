// Synthetic failures in a real Node worker. The parent and queued requests
// continue to use the packed evaluator's normal protocol.
const { appendFileSync, existsSync } = require("node:fs");
const {
  isMainThread,
  parentPort,
  resourceLimits,
} = require("node:worker_threads");
const assert = require("node:assert/strict");

if (!isMainThread) {
  assert.equal(resourceLimits.maxOldGenerationSizeMb, 256);
  assert.equal(process.env.WORKER_FIXTURE_MODE, undefined);
  const marker = "generations";
  const first = !existsSync(marker);
  appendFileSync(marker, "generation\n");
  const mode = require("node:path").basename(process.cwd());
  if (mode === "startup-death") throw Error("synthetic startup death");
  const pause = () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
  };
  if (mode === "startup-signal") {
    process.kill(process.pid, "SIGTERM");
    pause();
  }
  if (first && mode === "startup-stall") pause();
  const post = parentPort.postMessage.bind(parentPort);
  let started = 0;
  parentPort.postMessage = (reply) => {
    if (reply.kind === "started" && mode === "handshake-stall" && first)
      pause();
    post(reply);
    if (reply.kind !== "started") return;
    if (first && mode === "dynamic-restart" && ++started === 3) pause();
    if (mode === "signal") process.kill(process.pid, "SIGINT");
    if (mode === "heap" && first) {
      const retained = [];
      // At most 384 MiB of ordinary V8 array slots, no external buffers.
      for (let i = 0; i < 48; i++)
        retained.push(new Array(1024 * 1024).fill(i));
      throw Error("heap fixture completed without reaching the worker limit");
    }
  };
}
