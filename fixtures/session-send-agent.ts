import { appendFileSync, existsSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

const trace = process.env.TAUBE_TEST_SEND_TRACE;
const release = process.env.TAUBE_TEST_SEND_RELEASE;
if (!trace || !release) throw new Error("Missing session fixture paths");

const sessionId = crypto.randomUUID();
const mode = process.argv[2];
let heldPrompt: number | undefined;
let barrier: ReturnType<typeof setInterval> | undefined;

const log = (event: object) =>
  appendFileSync(trace, `${JSON.stringify(event)}\n`);

function send(message: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function commands(names: string[], id: string = sessionId) {
  send({
    method: "session/update",
    params: {
      sessionId: id,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: names.map((name) => ({ name, description: name })),
      },
    },
  });
}

function usage(used: number) {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "usage_update", used, size: 4096 },
    },
  });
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

function finish(id: number, instruction: string, stopReason = "end_turn") {
  chunk(`[${instruction}]`);
  send({ id, result: { stopReason } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case "session/new":
      log({
        method,
        sessionId,
        cwd: params.cwd,
        ...(params.mcpServers?.length && {
          servers: params.mcpServers.map(
            (server: { name: string }) => server.name,
          ),
        }),
      });
      if (mode === "early") {
        commands(["compact"]);
        commands([], "foreign");
      } else if (mode === "withdrawn") {
        commands(["compact"]);
        commands(["compact-extra"]);
        commands(["compact"], "foreign");
      }
      send({ id, result: { sessionId } });
      break;
    case "session/prompt": {
      const instruction = params.prompt[0].text;
      log({ method, sessionId: params.sessionId, instruction });
      if (params.sessionId !== sessionId || heldPrompt !== undefined) {
        send({ id, error: { code: -32602, message: "Invalid fixture turn" } });
      } else if (
        instruction === "hold initial turn" ||
        instruction === "hold next turn"
      ) {
        const initial = instruction === "hold initial turn";
        const gate = initial ? release : `${release}-next`;
        if (initial && mode && mode !== "partial") {
          if (mode === "late") commands(["compact"]);
          commands(mode === "withdrawn" ? ["compact"] : [], "foreign");
          usage(800);
        }
        if (mode === "partial") chunk("partial reply");
        heldPrompt = id;
        barrier = setInterval(() => {
          if (!existsSync(gate)) return;
          clearInterval(barrier);
          heldPrompt = undefined;
          finish(id, instruction);
        }, 15);
        barrier.unref();
      } else {
        if (instruction === "withdraw compact") commands([]);
        if (instruction === "/compact" && mode === "early") usage(143);
        finish(
          id,
          instruction,
          instruction === "fail queued turn" ? "max_tokens" : "end_turn",
        );
      }
      break;
    }
    case "session/cancel":
      if (heldPrompt !== undefined) {
        clearInterval(barrier);
        send({ id: heldPrompt, result: { stopReason: "cancelled" } });
        heldPrompt = undefined;
      }
      break;
    default:
      if (id !== undefined) {
        send({
          id,
          error: { code: -32601, message: "Unexpected fixture method" },
        });
      }
  }
}
