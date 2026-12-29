import { closeSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

// The barrier lets the test inspect a live turn and queue follow-ups.
const sessionId = crypto.randomUUID();
function frame(message: object) {
  return `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
}
function send(message: object) {
  process.stdout.write(frame(message));
}
function chunkMessage(
  sessionUpdate: string,
  text: string,
  id: string,
  fields: object,
) {
  return {
    method: "session/update",
    params: {
      sessionId: id,
      update: { sessionUpdate, content: { type: "text", text }, ...fields },
    },
  };
}
function chunk(
  sessionUpdate: string,
  text: string,
  id: string = sessionId,
  fields: object = {},
) {
  send(chunkMessage(sessionUpdate, text, id, fields));
}
const limits = existsSync("tool-limits")
  ? await Bun.file("tool-limits").text()
  : undefined;
function modelOptions(currentValue: string) {
  return [
    {
      id: "model",
      category: "model",
      type: "select",
      name: "Model",
      currentValue,
      options: ["default", "chosen"].map((value) => ({ name: value, value })),
    },
  ];
}
function tool(toolCallId: string) {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "tool_call", toolCallId, title: "Read" },
    },
  });
}
// Raw adapter updates: `early` after session/new, `turn` in a prompt.
const scripted = existsSync("updates.json")
  ? await Bun.file("updates.json").json()
  : {};
function sendUpdates(updates: object[] = []) {
  for (const update of updates)
    send({ method: "session/update", params: { sessionId, update } });
}
let turns = 0;
let permissionPrompt: number | undefined;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === "allowance-request") {
    chunk("agent_message_chunk", JSON.stringify(result.outcome));
    send({ id: permissionPrompt, result: { stopReason: "end_turn" } });
    continue;
  }
  if (method === "initialize" && existsSync("exit-initialize"))
    process.exit(23);
  if (method === "initialize")
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        ...(existsSync("claude-shell") && {
          agentInfo: {
            name: "@agentclientprotocol/claude-agent-acp",
            version: "1",
          },
        }),
      },
    });
  if (method === "session/new") {
    if (existsSync("permission-before-first-prompt")) {
      while (!existsSync("release")) await Bun.sleep(10);
      for (const peer of ["foreign", sessionId])
        send({
          method: "session/request_permission",
          id: peer,
          params: {
            sessionId: peer,
            toolCall: {
              toolCallId: peer === "foreign" ? "foreign" : "edit",
              title: "Edit fixture",
              kind: "edit",
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
    }
    send({
      id,
      result: {
        sessionId,
        modes: scripted.modes,
        ...(limits && { configOptions: modelOptions("default") }),
      },
    });
    sendUpdates(scripted.early);
    if (existsSync("early-events")) {
      chunk("agent_message_chunk", "before", sessionId, { messageId: "one" });
      for (const peer of ["foreign", sessionId])
        send({
          method: "session/update",
          params: {
            sessionId: peer,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: peer === "foreign" ? "foreign" : "early",
              title: "Read",
              kind: "read",
              name: "Read",
            },
          },
        });
      chunk("agent_message_chunk", "after", sessionId, { messageId: "two" });
    }
  }
  if (method === "session/set_mode" && scripted.afterDeliverySync) {
    sendUpdates([
      { sessionUpdate: "current_mode_update", currentModeId: params.modeId },
    ]);
    send({ id, result: {} });
    while (!existsSync("unknown-synced")) await Bun.sleep(10);
    sendUpdates(scripted.afterDeliverySync);
  }
  // The configuration reply is a barrier: these observations precede any prompt.
  if (method === "session/set_config_option" && limits) {
    if (limits === "capacity" || limits === "no-prompt") {
      for (let i = 0; i <= 1000; i++) tool(String(i));
      tool("1000");
    }
    if (limits === "text-boundary") {
      chunk("agent_message_chunk", "A");
      for (let i = 0; i < 32; i++) tool("x".repeat(300));
      chunk("agent_message_chunk", "B");
    }
    if (limits === "invalid-before") tool("x".repeat(5000));
    if (limits === "no-prompt")
      send({ id, error: { code: -32602, message: "Configuration failed" } });
    else send({ id, result: { configOptions: modelOptions("chosen") } });
  }
  if (method === "session/prompt") {
    turns++;
    if (limits) {
      if (limits === "capacity") tool("1000");
      if (limits === "invalid-after") tool("x".repeat(5000));
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    const prompt = params.prompt[0].text;
    if (prompt === "updates") {
      sendUpdates(scripted.turn);
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    // One write, so the reader sees the chunk and the reply in one read.
    if (prompt === "burst") {
      process.stdout.write(
        frame(
          chunkMessage("agent_message_chunk", "burst 🌊\n", sessionId, {}),
        ) + frame({ id, result: { stopReason: "end_turn" } }),
      );
      continue;
    }
    if (prompt === "allowance" || prompt === "open tools") {
      permissionPrompt = id;
      const scenario = await Bun.file("allowance.json").json();
      const updates =
        prompt === "open tools" ? scenario.open : scenario.updates;
      for (const update of updates ?? [])
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "tool_call", title: "Execute", ...update },
          },
        });
      if (prompt === "open tools") {
        chunk("agent_message_chunk", "tools open");
        while (!existsSync("release")) await Bun.sleep(10);
        send({ id, result: { stopReason: "end_turn" } });
        continue;
      }
      send({
        method: "session/request_permission",
        id: "allowance-request",
        params: {
          sessionId: scenario.foreign ? "foreign" : sessionId,
          toolCall: { toolCallId: "test", kind: "execute", ...scenario.call },
          options: (
            scenario.options ?? ["allow_always", "allow_once", "allow_once"]
          ).map((kind: string, index: number) => ({
            kind,
            name: kind,
            optionId: String(index),
          })),
        },
      });
      if (scenario.withdraw) {
        while (!existsSync("withdraw")) await Bun.sleep(10);
        send({
          method: "$/cancel_request",
          params: { requestId: "allowance-request" },
        });
      }
      continue;
    }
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
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 1,
            size: 2,
            _meta: { "_claude/model": `model-${turns}` },
          },
        },
      });
      const progress =
        prompt === "phases"
          ? { _meta: { codex: { phase: "commentary" } } }
          : { messageId: "progress" };
      const answer =
        prompt === "phases"
          ? { _meta: { codex: { phase: "final_answer" } } }
          : { messageId: "answer" };
      chunk("agent_message_chunk", "progress", sessionId, progress);
      chunk("agent_message_chunk", "  α", sessionId, answer);
      if (turns === 1) while (!existsSync("release")) await Bun.sleep(10);
      chunk("agent_thought_chunk", "thought", sessionId, answer);
      chunk("agent_message_chunk", "foreign", "foreign-session", answer);
      chunk("agent_message_chunk", `🌿${turns}\n`, sessionId, answer);
      if (prompt === "phases")
        chunk(
          "agent_message_chunk",
          "trailing commentary",
          sessionId,
          progress,
        );
      else
        chunk("agent_message_chunk", "nested", sessionId, {
          messageId: "child",
          _meta: { claudeCode: { parentToolUseId: "tool" } },
        });
      const response = frame({
        id,
        result: {
          stopReason: prompt === "cancel ids" ? "cancelled" : "end_turn",
        },
      });
      const late = chunkMessage(
        "agent_message_chunk",
        "outside the prompt",
        sessionId,
        { messageId: "late" },
      );
      process.stdout.write(response + frame(late));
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
