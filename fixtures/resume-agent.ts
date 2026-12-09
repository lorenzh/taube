import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode =
  process.argv[2] === "mode-from-file"
    ? readFileSync(".fixture-mode", "utf8")
    : process.argv[2];
if (mode === "noisy") console.error("fixture adapter diagnostic");
if (mode === "broken-config") {
  await new Promise<void>((done) =>
    process.stderr.write(
      `fixture startup chatter\n${".".repeat(32 * 1024)}\nCannot read adapter configuration: missing config.toml\n`,
      () => done(),
    ),
  );
  process.exit(23);
}
let permissionPromptId: number | undefined;
let native =
  mode === "unique" ? `fixture/${randomUUID()}` : "fixture/native-session";
const options = [
  {
    id: "engine",
    name: "Engine",
    category: "model",
    type: "select",
    currentValue: "fixture/v1",
    options: [{ value: "fixture/v1", name: "Fixture" }],
  },
  {
    id: "depth",
    name: "Depth",
    category: "thought_level",
    type: "select",
    currentValue: "deep thought",
    options: [{ value: "deep thought", name: "Deep" }],
  },
];
const selectionFixture = mode?.startsWith("selection");
let model = "fixture/default";
let effort = "low";
let sessionMode = "plan";
function selectionOptions() {
  const effortValues =
    model === "fixture/v1" && mode !== "selection-unsupported"
      ? ["low", "deep thought"]
      : ["low"];
  return [
    {
      ...options[0],
      currentValue: model,
      options: [
        { value: "fixture/default", name: "Default" },
        ...options[0].options,
      ],
    },
    ...(mode === "selection-modes"
      ? [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: sessionMode,
            options: ["plan", "act"].map((value) => ({ value, name: value })),
          },
        ]
      : []),
    {
      ...options[1],
      currentValue: effort,
      options: effortValues.map((value) => ({ value, name: value })),
    },
  ];
}
function send(message: object) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
}
function chunk(text: string, messageId?: string, sessionId = native) {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        messageId,
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  appendFileSync(
    "trace",
    `${JSON.stringify({ method, params, cwd: process.cwd(), dispatcher: process.env.TAUBE_DISPATCHER, pid: process.pid, argv: process.argv.slice(2) })}\n`,
  );
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities:
          mode === "resume-only" || mode === "selection-resume-only"
            ? { sessionCapabilities: { resume: {} } }
            : { loadSession: mode !== "unsupported" },
      },
    });
  } else if (method === "session/new") {
    if (selectionFixture) {
      send({
        id,
        result: { sessionId: native, configOptions: selectionOptions() },
      });
      if (mode === "selection-early-text") chunk("opened", "opened");
    } else if (mode === "legacy-current") {
      send({
        id,
        result: { sessionId: native, models: { currentModelId: "opus" } },
      });
    } else if (mode === "catalog") {
      send({
        method: "session/update",
        params: {
          sessionId: native,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "inspect", description: "Inspect" }],
          },
        },
      });
      send({ id, result: { sessionId: native, configOptions: options } });
    } else send({ id, result: { sessionId: native } });
  } else if (method === "session/set_config_option" && selectionFixture) {
    if (mode === "selection-early-text" && params.configId === "engine") {
      chunk("one", "setup");
      chunk("foreign", "setup", "another-session");
      chunk("two", "setup");
      chunk("three", "status");
    }
    const option = selectionOptions().find(
      (option) => option.id === params.configId,
    );
    if (!option?.options.some((choice) => choice.value === params.value))
      throw new Error("unexpected selection");
    if (params.configId === "engine") {
      model = params.value;
      effort = "low";
    } else if (params.configId === "mode") sessionMode = params.value;
    else {
      if (mode === "selection-hang-effort") continue;
      if (mode === "selection-auth") {
        send({
          id,
          error: { code: -32000, message: "Authentication required" },
        });
        continue;
      }
      effort = params.value;
      if (mode === "selection-model-drift") model = "fixture/default";
    }
    send({
      id,
      result:
        mode === "selection-no-metadata" ||
        (mode === "selection-unconfirmed" && params.configId === "depth")
          ? {}
          : { configOptions: selectionOptions() },
    });
  } else if (method === "session/set_config_option" && mode === "catalog") {
    const option = options.find((option) => option.id === params.configId);
    if (!option || params.value !== option.currentValue)
      throw new Error("unexpected selection");
    send({ id, result: { configOptions: options } });
  } else if (method === "session/load" || method === "session/resume") {
    if (mode === "method-missing") {
      send({ id, error: { code: -32601, message: "Method not found" } });
      continue;
    }
    if (
      mode === "missing" ||
      (mode === "unique"
        ? !params.sessionId.startsWith("fixture/")
        : params.sessionId !== native) ||
      params.cwd !== process.cwd()
    ) {
      send({ id, error: { code: -32602, message: "Native session missing" } });
    } else {
      native = params.sessionId;
      chunk("REPLAY");
      send({
        method: "session/update",
        params: {
          sessionId: native,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "replay",
            title: "Replay",
          },
        },
      });
      if (mode === "selection-retained") {
        model = "fixture/v1";
        effort = "deep thought";
        send({
          method: "session/update",
          params: {
            sessionId: native,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: selectionOptions(),
            },
          },
        });
        send({ id, result: {} });
      } else if (selectionFixture && mode !== "selection-no-metadata") {
        send({ id, result: { configOptions: selectionOptions() } });
        if (mode === "selection-early-text") chunk("opened", "opened");
      } else if (mode !== "hold-load") send({ id, result: {} });
    }
  } else if (method === "session/prompt") {
    chunk(
      params.prompt[0].text,
      mode === "selection-early-text" ? "answer" : undefined,
    );
    if (mode === "selection-change" || mode === "selection-change-fail-turn") {
      model = "fixture/v1";
      effort = "deep thought";
      send({
        method: "session/update",
        params: {
          sessionId: native,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: selectionOptions(),
          },
        },
      });
    }
    if (params.prompt[0].text === "request permission") {
      permissionPromptId = id;
      send({
        id: "fixture-permission",
        method: "session/request_permission",
        params: {
          sessionId: native,
          toolCall: {
            toolCallId: "edit",
            kind: "edit",
            title: "Edit file",
            locations: [{ path: `${process.cwd()}/file.txt` }],
          },
          options: [{ optionId: "once", kind: "allow_once", name: "Allow" }],
        },
      });
    } else if (params.prompt[0].text !== "hold-prompt")
      send({
        id,
        result: {
          stopReason:
            mode === "fail-turn" ||
            mode === "selection-fail-turn" ||
            mode === "selection-change-fail-turn"
              ? "max_tokens"
              : "end_turn",
        },
      });
  } else if (id === "fixture-permission") {
    chunk(result?.outcome?.outcome);
    send({ id: permissionPromptId, result: { stopReason: "end_turn" } });
  }
}
