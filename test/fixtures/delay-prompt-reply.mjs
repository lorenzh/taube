import { setImmediate } from "node:timers/promises";
import { ClientContext } from "@agentclientprotocol/sdk";

const request = ClientContext.prototype.request;
ClientContext.prototype.request = function (method, ...args) {
  const reply = request.call(this, method, ...args);
  if (method !== "session/prompt") return reply;
  // Let the reader drain the trailing notification from the same pipe write
  // before the caller can resume from the resolved prompt promise.
  return reply.then(async (result) => {
    await setImmediate();
    return result;
  });
};
