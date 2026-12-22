// Minimal local ACP peer for end-to-end dispatch tests.
import { spawn } from "node:child_process";
import { closeSync, existsSync, writeFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const target = process.argv[2];
const agentInfoName = process.argv[3];
const selections: Record<string, string> = {
  model: "standard",
  [target === "claude" ? "effort" : "reasoning_effort"]: "low",
  ...(target === "claude" ? { mode: "default" } : {}),
};
const models = ["standard", "alternate", "alternate[effort=high]"];
const sessionId = crypto.randomUUID();
let promptId: number | undefined;
let permissionError = false;
let echoPermission = false;
let stopPendingPermission = false;
let cancelOnRejection = false;

function send(message: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
function options() {
  return Object.entries(selections).map(([id, currentValue]) => ({
    id,
    name: id,
    type: "select",
    category: id === "model" || id === "mode" ? id : "thought_level",
    currentValue:
      agentInfoName === "unconfirmed" && id === "effort" ? "" : currentValue,
    options: (id === "model"
      ? models
      : id === "mode"
        ? ["default", "acceptEdits"]
        : ["low", "high"]
    ).map((value) => ({
      name: value,
      value,
    })),
  }));
}
function reportConfigOptions() {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: options(),
      },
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
function usage(fields: object, id = sessionId) {
  send({
    method: "session/update",
    params: {
      sessionId: id,
      update: { sessionUpdate: "usage_update", ...fields },
    },
  });
}
const turnUsage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          ...(agentInfoName && {
            agentInfo: { name: agentInfoName, version: "1.0.0" },
          }),
        },
      });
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
      if (
        instruction === "background sleep" ||
        instruction === "hold background sleep"
      ) {
        promptId = id;
        const tag = `taube-fixture-${sessionId}`;
        const child = spawn("sleep", ["100"], {
          argv0: tag,
          detached: true,
          stdio: "ignore",
        });
        writeFileSync(
          "background.json",
          JSON.stringify({ pid: child.pid, tag }),
        );
        child.unref();
        chunk("ready");
        if (instruction === "background sleep")
          send({ id, result: { stopReason: "end_turn" } });
        break;
      }
      const withCwd = instruction === "bash with cwd";
      stopPendingPermission = instruction === "stop caller permission";
      cancelOnRejection = instruction === "cancel on reject";
      // These strings are ACP data only. The fixture never launches either tool.
      const external =
        instruction === "push permission" ||
        instruction === "finish pending push"
          ? "git push origin HEAD:refs/heads/fixture"
          : instruction === "pr permission"
            ? "gh pr create --draft --title Fixture --body Fixture"
            : withCwd
              ? "echo fixture"
              : undefined;
      const unknown = instruction === "unknown permission";
      const write =
        instruction === "withdraw permission" ||
        instruction === "overlapping permissions" ||
        instruction === "write permission" ||
        instruction === "caller permission" ||
        cancelOnRejection ||
        stopPendingPermission;
      echoPermission = !!external || write || unknown;
      if (
        echoPermission ||
        instruction === "permission" ||
        instruction === "permission by id"
      ) {
        promptId = id;
        permissionError = instruction === "permission by id";
        const detail = { title: "Write file: PRIVATE_PATH", kind: "edit" };
        // The Claude adapter repeats Bash's description and includes the Write
        // input and diff in the permission request.
        const description = "Publish fixture branch";
        const filePath = `${process.cwd()}/fixture.txt`;
        const toolCall = external
          ? target === "claude"
            ? {
                name: "Bash",
                status: "pending",
                title: external,
                kind: "execute",
                rawInput: {
                  command: external,
                  description,
                  ...(withCwd && { cwd: process.cwd() }),
                },
                content: [
                  {
                    type: "content",
                    content: { type: "text", text: description },
                  },
                ],
              }
            : {
                title: "Read file",
                kind: "execute",
                rawInput: { command: external, cwd: process.cwd() },
              }
          : write
            ? target === "claude"
              ? {
                  name: "Write",
                  status: "pending",
                  title: "Write fixture.txt",
                  kind: "edit",
                  rawInput: { file_path: filePath, content: "PRIVATE_INPUT" },
                  content: [
                    {
                      type: "diff",
                      path: filePath,
                      oldText: null,
                      newText: "PRIVATE_INPUT",
                    },
                  ],
                  locations: [{ path: filePath }],
                }
              : {
                  kind: "edit",
                  title: "Apply patch",
                  locations: [{ path: filePath }],
                }
            : unknown
              ? target === "claude"
                ? {
                    kind: "other",
                    name: "mcp__fixture__lookup",
                    status: "pending",
                    title: "Look up fixture",
                    rawInput: {
                      query: "fixture widget",
                      token: "PRIVATE_TOKEN",
                    },
                  }
                : {}
              : { rawInput: { contents: "PRIVATE_INPUT" } };
        if (unknown && target === "codex") {
          send({
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "write",
                title: "Look up fixture",
                kind: "other",
                rawInput: { query: "fixture widget", token: "PRIVATE_TOKEN" },
              },
            },
          });
        }
        if (permissionError) {
          for (const [peer, toolCallId, fields] of [
            [
              sessionId,
              "write",
              { name: "Bash", kind: "execute", title: "echo PRIVATE_COMMAND" },
            ],
            [sessionId, "write", { title: "echo PRIVATE_COMMAND" }],
            [sessionId, "other", { name: "Read", title: "Read", kind: "read" }],
            [
              "foreign",
              "write",
              { name: "Write", title: "Write", kind: "edit" },
            ],
          ] as const) {
            send({
              method: "session/update",
              params: {
                sessionId: peer,
                update: {
                  sessionUpdate:
                    "kind" in fields ? "tool_call" : "tool_call_update",
                  toolCallId,
                  ...fields,
                  rawOutput: "PRIVATE_OUTPUT",
                },
              },
            });
          }
        }
        const permissionRequest = {
          id:
            instruction === "overlapping permissions"
              ? "first-permit"
              : "permit",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId: "write",
              ...(permissionError || unknown ? {} : detail),
              ...toolCall,
            },
            options: [
              {
                optionId: target === "claude" ? "allow-once" : "allow_once",
                name: "Allow PRIVATE_LABEL",
                kind: "allow_once",
              },
              {
                optionId: cancelOnRejection
                  ? "cancel"
                  : target === "claude"
                    ? "reject"
                    : "deny",
                name: "Deny",
                kind: "reject_once",
              },
              ...(cancelOnRejection
                ? [
                    {
                      optionId: "deny_always",
                      name: "Always deny",
                      kind: "reject_always",
                    },
                  ]
                : []),
            ],
          },
        };
        send(permissionRequest);
        if (instruction === "withdraw permission") {
          while (!existsSync("withdraw")) await delay(10);
          send({ method: "$/cancel_request", params: { requestId: "permit" } });
        }
        if (instruction === "overlapping permissions") {
          while (!existsSync("second-request")) await delay(10);
          send({
            ...permissionRequest,
            id: "second-permit",
            params: {
              ...permissionRequest.params,
              toolCall: {
                ...permissionRequest.params.toolCall,
                toolCallId: "second",
              },
            },
          });
          while (!existsSync("finish-turn")) await delay(10);
          send({ id, result: { stopReason: "end_turn" } });
        }
        if (instruction === "finish pending push") {
          while (!existsSync("finish-turn")) await delay(10);
          send({ id, result: { stopReason: "end_turn" } });
        }
      } else if (instruction === "wait" || instruction === "text-only push") {
        promptId = id;
        chunk(instruction === "wait" ? "ready" : "May I run git push?");
      } else if (instruction === "between turns") {
        chunk("ready");
        while (!existsSync("release")) await delay(10);
        send({ id, result: { stopReason: "end_turn" } });
        selections.reasoning_effort = "high";
        reportConfigOptions();
      } else if (instruction === "gated effort update") {
        chunk("ready");
        while (!existsSync("change-effort")) await delay(10);
        selections[target === "claude" ? "effort" : "reasoning_effort"] =
          "high";
        reportConfigOptions();
        while (!existsSync("repeat-effort")) await delay(10);
        reportConfigOptions();
        chunk("repeated");
        while (!existsSync("finish-turn")) await delay(10);
        send({ id, result: { stopReason: "end_turn" } });
      } else if (instruction === "/model alternate") {
        selections.model = "alternate";
        selections.reasoning_effort = "high";
        reportConfigOptions();
        while (!existsSync("release")) await delay(10);
        send({ id, result: { stopReason: "end_turn" } });
      } else if (instruction === "activity burst") {
        chunk("ready");
        while (!existsSync("burst")) await delay(10);
        for (let i = 0; i < 64; i++) chunk("x");
        await delay(20);
        chunk("quiet");
        while (!existsSync("finish-turn")) await delay(10);
        chunk("done");
        send({ id, result: { stopReason: "end_turn" } });
      } else if (instruction === "context window") {
        chunk("ready");
        while (!existsSync("report-context")) await delay(10);
        const context = { used: 0, size: 128 };
        usage({ ...context, cost: { amount: 1.25, currency: "USD" } });
        while (!existsSync("change-amount")) await delay(10);
        usage({ ...context, cost: { amount: 0, currency: "USD" } });
        while (!existsSync("change-unit")) await delay(10);
        usage({ ...context, cost: { amount: 0, currency: "credits" } });
        while (!existsSync("finish-context")) await delay(10);
        usage({ used: 12, size: 256 });
        reportConfigOptions();
        usage({ used: 99, size: 256 }, `${sessionId}-foreign`);
        usage({ used: -1, size: 256 });
        usage({ used: 1.5, size: 256 });
        usage({ used: Number.MAX_SAFE_INTEGER + 1, size: 256 });
        usage({ used: 8, size: Number.MAX_SAFE_INTEGER + 1 });
        usage({ used: 8, size: 0 });
        usage({ used: 8 });
        send({ id, result: { stopReason: "end_turn", usage: turnUsage } });
      } else if (
        [
          "observed model",
          "mixed models",
          "reject after usage",
          "hold after usage",
        ].includes(instruction)
      ) {
        const ids =
          instruction === "mixed models"
            ? [
                "concrete-1",
                ...Array.from({ length: 10 }, (_, n) => `concrete-${n + 1}`),
              ]
            : ["concrete-1"];
        for (const model of ids)
          usage({ used: 50, size: 100, _meta: { "_claude/model": model } });
        chunk("observed usage");
        if (instruction === "reject after usage")
          send({ id, error: { code: -32042, message: "rejected prompt" } });
        else if (instruction !== "hold after usage")
          send({ id, result: { stopReason: "end_turn" } });
      } else if (instruction === "turn usage only") {
        usage({ used: 8 });
        send({ id, result: { stopReason: "end_turn", usage: turnUsage } });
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
          taubeHome: process.env.LOSOFT_TAUBE_HOME,
          hasLegacyHome: Object.hasOwn(process.env, "LOSOFT_TABE_HOME"),
        });
        chunk(reply.slice(0, 1));
        chunk(reply.slice(1));
        send({ id, result: { stopReason: "end_turn" } });
      }
      break;
    }
    case "session/cancel":
      // Keep the prompt open until the caller permission reply reaches the peer.
      if (stopPendingPermission) break;
      send({ id: promptId, result: { stopReason: "cancelled" } });
      break;
    default:
      if (id === "permit") {
        if (echoPermission) chunk(JSON.stringify(result.outcome));
        else if (result?.outcome?.outcome !== "cancelled")
          throw new Error("Expected cancellation");
        const rejected =
          cancelOnRejection &&
          ["cancel", "deny_always"].includes(result.outcome.optionId);
        send(
          permissionError
            ? {
                id: promptId,
                error: { code: -32042, message: "PRIVATE_ERROR" },
              }
            : {
                id: promptId,
                result: {
                  stopReason:
                    stopPendingPermission || rejected
                      ? "cancelled"
                      : "end_turn",
                },
              },
        );
      }
  }
}
