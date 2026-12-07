// ACP peer for interrupt handoffs. It holds the first prompt until a cancel.
// Modes (argv[2]):
// - exit: acknowledge the cancel and exit before the next prompt (default).
// - usage: acknowledge the cancel, send a session-wide usage update, exit.
// - silent: take the replacement and stay silent until the gate file
//   (argv[3]) exists; it creates "<gate>-read" when the replacement arrives.
// - model: report a model on the first turn.
// - edit: the replacement writes two files before its first update.
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "exit";
const gate = process.argv[3];
const sessionId = crypto.randomUUID();
let cwd = process.cwd();
let held: number | undefined;
let prompts = 0;

function send(message: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function update(fields: object) {
  send({ method: "session/update", params: { sessionId, update: fields } });
}

function reply(id: number, text: string) {
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
  send({ id, result: { stopReason: "end_turn" } });
}

function cancelled() {
  if (held === undefined) return;
  send({ id: held, result: { stopReason: "cancelled" } });
  held = undefined;
  if (mode === "exit") process.exit(0);
  if (mode === "usage")
    setTimeout(() => {
      update({ sessionUpdate: "usage_update", used: 10, size: 100 });
      setTimeout(() => process.exit(0), 300);
    }, 300);
}

function later(id: number, text: string) {
  if (mode === "usage") return;
  if (mode === "silent" && prompts === 2 && gate) {
    writeFileSync(`${gate}-read`, "");
    const timer = setInterval(() => {
      if (!existsSync(gate)) return;
      clearInterval(timer);
      reply(id, "replacement");
    }, 20);
    return;
  }
  if (mode === "edit" && prompts === 2) {
    writeFileSync(join(cwd, "edit-a.txt"), "a\n");
    writeFileSync(join(cwd, "edit-b.txt"), "b\n");
  }
  reply(id, `[${text}]`);
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === "session/new") {
    cwd = params.cwd;
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    prompts++;
    if (prompts > 1) later(id, params.prompt[0].text);
    else {
      if (mode === "model")
        update({
          sessionUpdate: "usage_update",
          used: 5,
          size: 100,
          _meta: { "_claude/model": "model-one" },
        });
      held = id;
    }
  } else if (method === "session/cancel") cancelled();
  else if (id !== undefined)
    send({ id, error: { code: -32601, message: "Unexpected fixture method" } });
}
