import { appendFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

// Replay adapter replies in order and record which ACP calls reached the peer.
const replies: { notify?: object; [key: string]: unknown }[] = JSON.parse(
  process.argv[2],
);
function send(message: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  appendFileSync("methods", `${method}\n`);
  if (method === "session/set_mode" || params?.configId === "mode")
    appendFileSync("mode-requests", `${JSON.stringify(params)}\n`);
  const reply =
    method === "initialize"
      ? { protocolVersion: 1, agentCapabilities: {} }
      : method === "session/prompt"
        ? { stopReason: "end_turn" }
        : replies.shift();
  if (!reply) throw new Error(`Unexpected fixture request: ${method}`);
  const { notify, rpcError, ...result } = reply;
  if (notify) send({ method: "session/update", params: notify });
  send(rpcError ? { id, error: rpcError } : { id, result });
}

// Wait for stdin to close before reporting the configured shutdown status.
process.exitCode = Number(process.argv[3] ?? 0);
