// Loaded before the Node CLI so even attempts in module initialization count.
const { appendFileSync } = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const child = require("node:child_process");
const http = require("node:http");
const https = require("node:https");

function trace(object, methods) {
  for (const method of methods) {
    const original = object[method];
    object[method] = function (...args) {
      appendFileSync(process.env.TAUBE_TEST_CALL_LOG, `${method}\n`);
      if (process.env.TAUBE_TEST_REFUSE_CALLS) throw Error(method);
      return original.apply(this, args);
    };
  }
}
appendFileSync(process.env.TAUBE_TEST_CALL_LOG, "loaded\n");
trace(globalThis, ["fetch"]);
trace(http, ["get", "request"]);
trace(https, ["get", "request"]);
trace(child, [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);
syncBuiltinESMExports();
