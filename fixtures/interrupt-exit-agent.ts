// ACP peer that acknowledges a cancel and exits before the next prompt.
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

const sessionId = crypto.randomUUID();
let held: number | undefined;

function send(message: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") send({ id, result: { sessionId } });
  else if (method === "session/prompt" && held === undefined) held = id;
  else if (method === "session/cancel" && held !== undefined) {
    send({ id: held, result: { stopReason: "cancelled" } });
    process.exit(0);
  } else if (id !== undefined)
    send({ id, error: { code: -32601, message: "Unexpected fixture method" } });
}
