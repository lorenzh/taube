import { closeSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

// The barrier lets the test inspect a live turn and queue follow-ups.
const sessionId = crypto.randomUUID();
function send(message: object) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
function chunk(
  sessionUpdate: string,
  text: string,
  id: string = sessionId,
  fields: object = {},
) {
  send({
    method: "session/update",
    params: {
      sessionId: id,
      update: { sessionUpdate, content: { type: "text", text }, ...fields },
    },
  });
}
let turns = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") {
    if (existsSync("permission-before-first-prompt")) {
      while (!existsSync("release")) await Bun.sleep(10);
      send({
        method: "session/request_permission",
        id: "permit",
        params: {
          sessionId,
          toolCall: { toolCallId: "edit", title: "Edit fixture", kind: "edit" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
    }
    send({ id, result: { sessionId } });
  }
  if (method === "session/prompt") {
    turns++;
    const prompt = params.prompt[0].text;
    if (prompt === "chunk ids") {
      for (const [chunkId, text] of ["plain", " text"].entries())
        send({
          method: "session/update",
          params: {
            sessionId,
            _meta: {
              promptId: "prompt",
              chunkId,
              updateType: "AgentMessageChunk",
            },
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          },
        });
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (prompt === "phases" || prompt === "ids" || prompt === "cancel ids") {
      const progress = { messageId: "progress" };
      const answer = { messageId: "answer" };
      const phase = (phase: string) =>
        prompt === "phases" ? { _meta: { codex: { phase } } } : {};
      chunk("agent_message_chunk", "progress\n", sessionId, {
        ...progress,
        ...phase("commentary"),
      });
      chunk("agent_message_chunk", "  α", sessionId, {
        ...answer,
        ...phase("final_answer"),
      });
      if (turns === 1) while (!existsSync("release")) await Bun.sleep(10);
      chunk("agent_thought_chunk", "thought", sessionId, answer);
      chunk("agent_message_chunk", "foreign", "foreign-session", answer);
      chunk("agent_message_chunk", `🌿${turns}\n`, sessionId, answer);
      if (prompt === "phases")
        chunk("agent_message_chunk", "trailing commentary", sessionId, {
          messageId: "after",
          ...phase("commentary"),
        });
      else
        chunk("agent_message_chunk", "nested", sessionId, {
          messageId: "child",
          _meta: { claudeCode: { parentToolUseId: "tool" } },
        });
      send({
        id,
        result: {
          stopReason: prompt === "cancel ids" ? "cancelled" : "end_turn",
        },
      });
      chunk("agent_message_chunk", "outside the prompt", sessionId, {
        messageId: "late",
      });
      continue;
    }
    chunk("agent_thought_chunk", "hidden reasoning");
    chunk("user_message_chunk", "echoed user update");
    chunk("agent_message_chunk", "another session", "foreign");
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool",
          title: "tool details",
        },
      },
    });
    console.error("private stderr");
    chunk("agent_message_chunk", "α\r\n");
    if (turns === 1) {
      while (!existsSync("release")) await Bun.sleep(10);
    }
    chunk("agent_message_chunk", params.prompt[0].text);
    if (params.prompt[0].text === "close input") closeSync(0);
    send({
      id,
      result: { stopReason: turns === 1 ? "end_turn" : "max_tokens" },
    });
  }
}
