// Synthetic failures in a real Node worker. The parent and queued requests
// continue to use the packed evaluator's normal protocol.
const { appendFileSync, existsSync } = require("node:fs");
const {
  isMainThread,
  parentPort,
  resourceLimits,
} = require("node:worker_threads");
const assert = require("node:assert/strict");

// Deliver a late start notification on the retired worker only after the
// replacement is accepting a queued request.
if (isMainThread && process.env.WORKER_FIXTURE_MODE === "stale-start") {
  const threads = require("node:worker_threads");
  let retired;
  threads.Worker = class extends threads.Worker {
    postMessage(request) {
      if (!retired) retired = this;
      if (retired !== this) {
        retired.emit("message", { kind: "started" });
        appendFileSync("late-start", "sent\n");
      }
      super.postMessage(request);
    }
  };
  require("node:module").syncBuiltinESMExports();
}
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
    // Build a live heap before the one-second evaluation clock starts.
    // Keep the handshake below the real 256 MiB limit, then cross it
    // during the first request. Double arrays contain no object pointers.
    const pressure = first && mode === "heap" && reply.kind === "started";
    const retained = [];
    if (pressure) {
      for (let i = 0; i < 24; i++)
        retained.push(new Array(1024 * 1024).fill(i + 0.5));
    }
    post(reply);
    if (reply.kind !== "started") return;
    if (first && mode === "dynamic-restart" && ++started === 3) pause();
    if (first && mode === "stale-start") pause();
    if (mode === "signal") process.kill(process.pid, "SIGINT");
    if (pressure) {
      for (let i = 24; i < 48; i++)
        retained.push(new Array(1024 * 1024).fill(i + 0.5));
      throw Error("heap fixture completed without reaching the worker limit");
    }
  };
}
