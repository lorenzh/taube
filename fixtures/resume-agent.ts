import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const native = "fixture/native-session";
const mode = process.argv[2];
function send(message: object) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
}
function chunk(text: string) {
  send({
    method: "session/update",
    params: {
      sessionId: native,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(
    "trace",
    `${JSON.stringify({ method, params, cwd: process.cwd(), dispatcher: process.env.TAUBE_DISPATCHER, pid: process.pid })}\n`,
  );
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: mode !== "unsupported" },
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: native } });
  } else if (method === "session/load") {
    if (
      mode === "missing" ||
      params.sessionId !== native ||
      params.cwd !== process.cwd()
    ) {
      send({ id, error: { code: -32602, message: "Native session missing" } });
    } else {
      chunk("REPLAY");
      if (mode !== "hold-load") send({ id, result: {} });
    }
  } else if (method === "session/prompt") {
    chunk(params.prompt[0].text);
    if (params.prompt[0].text !== "hold-prompt")
      send({
        id,
        result: {
          stopReason: mode === "fail-turn" ? "max_tokens" : "end_turn",
        },
      });
  }
}
