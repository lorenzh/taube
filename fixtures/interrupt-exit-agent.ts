// ACP peer for interrupt handoffs. It holds the first prompt until a cancel.
// Arguments: MODE [GATE] [CANCEL_DELAY_MS]. Modes:
// - exit: acknowledge the cancel and exit before the next prompt (default).
// - usage: acknowledge the cancel, send a session-wide usage update, exit.
// - silent: take the replacement and stay silent until the gate file
//   exists. It creates "<gate>-read" when the replacement arrives. A cancel
//   ends the silent replacement as cancelled.
// - confirm: like silent, with a text update before waiting at the gate.
// - model: report a model on the first turn.
// - edit: the replacement writes two files before its first update.
// Each cancel is acknowledged after CANCEL_DELAY_MS (default 0).
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "exit";
const gate = process.argv[3];
const cancelDelay = Number(process.argv[4] ?? 0);
const sessionId = crypto.randomUUID();
let cwd = process.cwd();
let active: { id: number; prompt: number; timer?: NodeJS.Timeout } | undefined;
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

function afterFirstCancel() {
  if (mode === "exit") process.exit(0);
  if (mode === "usage")
    setTimeout(() => {
      update({ sessionUpdate: "usage_update", used: 10, size: 100 });
      setTimeout(() => process.exit(0), 300);
    }, 300);
}

function cancel() {
  const current = active;
  if (!current) return;
  setTimeout(() => {
    if (active !== current) return;
    clearInterval(current.timer);
    active = undefined;
    send({ id: current.id, result: { stopReason: "cancelled" } });
    if (current.prompt === 1) afterFirstCancel();
  }, cancelDelay);
}

function silent(id: number) {
  if (gate) writeFileSync(`${gate}-read`, "");
  const held = { id, prompt: prompts } as NonNullable<typeof active>;
  held.timer = setInterval(() => {
    if (!gate || !existsSync(gate)) return;
    clearInterval(held.timer);
    active = undefined;
    reply(id, "replacement");
  }, 20);
  active = held;
}

function later(id: number, text: string) {
  if (mode === "usage") return;
  if ((mode === "silent" || mode === "confirm") && prompts === 2) {
    if (mode === "confirm")
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "taking the replacement" },
      });
    return silent(id);
  }
  if (mode === "edit" && prompts === 2) {
    writeFileSync(join(cwd, "edit-a.txt"), "a\n");
    writeFileSync(join(cwd, "edit-b.txt"), "b\n");
  }
  reply(id, `[${text}]`);
}

function first(id: number) {
  if (mode === "model")
    update({
      sessionUpdate: "usage_update",
      used: 5,
      size: 100,
      _meta: { "_claude/model": "model-one" },
    });
  active = { id, prompt: 1 };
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
    else first(id);
  } else if (method === "session/cancel") cancel();
  else if (id !== undefined)
    send({ id, error: { code: -32601, message: "Unexpected fixture method" } });
}
