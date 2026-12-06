// ACP peer for workflow tests. It replies with the text after "SAY:" and
// answers a schema correction with an empty findings list. "HOLD" gets no reply.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

let sessionId = `fixture/${randomUUID()}`;
function send(message: object) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({
      id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/load") {
    sessionId = params.sessionId;
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    const prompt: string = params.prompt[0].text;
    if (prompt.startsWith("HOLD")) continue;
    const say = /SAY:([\s\S]*?)(\n\nEnd your reply|$)/.exec(prompt)?.[1];
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: prompt.startsWith("The reply does not match")
              ? '{"findings":[]}'
              : (say ?? "no directive"),
          },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
