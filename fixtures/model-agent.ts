import { appendFileSync, closeSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [, , target, scenario] = process.argv;
const trace = process.env.TAUBE_TEST_MODEL_TRACE;
if (!trace) throw new Error("Missing fixture trace directory");
const log = (event: string) =>
  appendFileSync(join(trace, target), `${event}\n`);

const standard = { value: "standard-id", name: "Standard Model" };
const fast = { value: "fast[effort=high]", name: "Fast Model" };
const modern = {
  configOptions: [
    {
      id: "model-choice",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: standard.value,
      options: [
        { group: "default", name: "Default", options: [standard, fast] },
        { group: "other", name: "Other", options: [standard] },
      ],
    },
    {
      id: "agent-mode",
      name: "Agent mode",
      category: "mode",
      type: "select",
      currentValue: "code",
      options: [
        {
          group: "modes",
          name: "Modes",
          options: [{ value: "code", name: "Code" }],
        },
      ],
    },
    {
      id: "depth",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: [{ value: "low", name: "Low" }],
    },
  ],
};
const legacy = {
  modes: {
    currentModeId: "plan",
    availableModes: [
      { id: "plan", name: "Plan" },
      { id: "act", name: "Act" },
      { id: "plan", name: "Plan alias" },
    ],
  },
  models: {
    currentModelId: "legacy-id",
    availableModels: [
      { modelId: "legacy-id", name: "Legacy Model" },
      { modelId: "other-id", name: "Other Model" },
      { modelId: "legacy-id", name: "Legacy Model Alias" },
    ],
  },
};
const empty = {
  configOptions: [{ ...modern.configOptions[0], options: [] }],
};
const advertisements: Record<string, object> = {
  grouped: { ...legacy, ...modern },
  legacy,
  empty,
  "no-advertisement": {},
  "modes-only": { modes: legacy.modes },
};

function send(id: number | undefined, reply: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
}

log(`spawn ${process.cwd()}`);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  log(method === "session/new" ? `${method} ${params.cwd}` : method);
  if (method === "initialize") {
    if (scenario === "signal-before-session")
      process.kill(process.pid, "SIGTERM");
    if (scenario === "close-stdout") {
      closeSync(1);
      setInterval(() => {}, 1000);
      break;
    }
    send(id, { result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === "session/new") {
    if (scenario === "exit-before-session") {
      writeSync(
        2,
        `fixture-secret-from-stderr at adapter.example.invalid in ${process.env.HOME}\n`,
      );
      process.exit(3);
    }
    if (scenario === "auth-required") {
      send(id, { error: { code: -32000, message: "Authentication required" } });
    } else {
      const sessionId = crypto.randomUUID();
      send(id, {
        result: {
          sessionId,
          ...advertisements[scenario],
        },
      });
      if (scenario === "empty") {
        const update = {
          sessionUpdate: "available_commands_update",
          availableCommands: [],
        };
        setTimeout(
          () =>
            send(undefined, {
              method: "session/update",
              params: { sessionId, update },
            }),
          20,
        );
      }
    }
  } else if (id !== undefined) {
    send(id, {
      error: { code: -32601, message: "Unexpected fixture request" },
    });
  }
}
