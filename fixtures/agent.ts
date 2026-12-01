// Minimal local ACP peer for end-to-end dispatch tests.
import { closeSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

const target = process.argv[2];
const selections: Record<string, string> = { model: "standard" };
if (target !== "cursor")
  selections[target === "claude" ? "effort" : "reasoning_effort"] = "low";
const models = [
  "standard",
  target === "cursor" ? "alternate[effort=high]" : "alternate",
];
const sessionId = crypto.randomUUID();
let promptId: number | undefined;

function send(message: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
function options() {
  return Object.entries(selections).map(([id, currentValue]) => ({
    id,
    name: id,
    type: "select",
    category: id === "model" ? "model" : "thought_level",
    currentValue,
    options: (id === "model" ? models : ["low", "high"]).map((value) => ({
      name: value,
      value,
    })),
  }));
}
function chunk(text: string) {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case "session/new":
      if (process.env.TAUBE_FIXTURE_SIGNED_OUT === "1") {
        send({
          id,
          error: { code: -32000, message: "Authentication required" },
        });
        break;
      }
      send({ id, result: { sessionId, configOptions: options() } });
      break;
    case "session/set_config_option":
      if (
        !options().some(
          (option) =>
            option.id === params.configId &&
            option.options.some((choice) => choice.value === params.value),
        )
      ) {
        send({ id, error: { code: -32602, message: "Unsupported selection" } });
      } else {
        selections[params.configId] = params.value;
        send({ id, result: { configOptions: options() } });
      }
      break;
    case "session/prompt": {
      const instruction = params.prompt[0].text;
      if (instruction === "permission") {
        promptId = id;
        send({
          id: "permit",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId: "write",
              title: "Write fixture",
              kind: "edit",
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else if (instruction === "wait") {
        promptId = id;
        chunk("ready");
      } else if (instruction === "exit before completion") {
        process.exit(0);
      } else if (instruction === "close stdout during a turn") {
        chunk("partial");
        closeSync(1);
      } else if (instruction === "cancelled" || instruction === "max_tokens") {
        chunk("partial");
        send({ id, result: { stopReason: instruction } });
      } else {
        const reply = JSON.stringify({
          target,
          cwd: process.cwd(),
          selections,
          instruction,
          sessionId,
          codexPath: process.env.CODEX_PATH,
          dispatcher: process.env.TAUBE_DISPATCHER,
        });
        chunk(reply.slice(0, 1));
        chunk(reply.slice(1));
        send({ id, result: { stopReason: "end_turn" } });
      }
      break;
    }
    case "session/cancel":
      send({ id: promptId, result: { stopReason: "cancelled" } });
      break;
    default:
      if (id === "permit")
        send({ id: promptId, result: { stopReason: "end_turn" } });
  }
}
