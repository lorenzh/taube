// Preloaded only into the dispatch process. Exercise the real transport and
// journal while controlling one pipe write or file sync from the test.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const mode = readFileSync("delivery-test", "utf8");
const handle = await open("delivery-test");
const prototype = Object.getPrototypeOf(handle);
await handle.close();
const append = prototype.appendFile;
const sync = prototype.sync;
const transitions = new WeakMap();
prototype.appendFile = async function (data, ...args) {
  await append.call(this, data, ...args);
  if (
    typeof data === "string" &&
    data.includes('"type":"delivery"') &&
    data.includes('"promptDelivered":null')
  )
    transitions.set(this, "unknown");
  if (typeof data === "string" && data.includes('"type":"sending"'))
    transitions.set(this, "sending");
};
prototype.sync = async function () {
  const phase = transitions.get(this);
  transitions.delete(this);
  if (phase === "unknown" && mode === "fail-sync")
    throw new Error("fixture delivery sync failure");
  await sync.call(this);
  if (phase === "unknown") writeFileSync("unknown-synced", "");
  if (phase === "unknown" && mode === "mode-change") {
    while (!existsSync("release")) await delay(10);
  }
  if (phase === "sending" && mode === "between") {
    writeFileSync("between-turns", "");
    await new Promise(() => {});
  }
};

const write = Socket.prototype.write;
Socket.prototype.write = function (data, ...args) {
  if (!Buffer.from(data).toString().includes('"method":"session/prompt"'))
    return write.call(this, data, ...args);
  writeFileSync("prompt-write", "");
  // Deliver the complete request but withhold pipe confirmation. Only an
  // inbound reply matching the request ID can confirm this prompt.
  if (mode === "peer-reply") return write.call(this, data, () => {});
  if (mode === "partial" || mode === "reject-write") {
    readFileSync("unknown-synced");
    const callback = args.at(-1);
    return write.call(this, Buffer.from(data).subarray(0, 8), () => {
      writeFileSync("partial-write", "");
      if (mode === "reject-write")
        callback(new Error("fixture partial pipe write"));
    });
  }
  return write.call(this, data, ...args);
};
