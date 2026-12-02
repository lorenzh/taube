import { appendFileSync, writeSync } from "node:fs";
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
      id: "reasoning_effort",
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
const effortModels = [standard, fast, { value: "basic", name: "Basic" }];
let selectorId = "initial-model-selector";
const sessionId = crypto.randomUUID();
function effortSnapshot(model: string) {
  const selector = {
    ...modern.configOptions[0],
    id: selectorId,
    currentValue: model,
    options: effortModels,
  };
  if (model === "basic") return [selector];
  const value = model === standard.value ? "low" : "high";
  return [
    selector,
    {
      ...modern.configOptions[2],
      id: `thought-${model}`,
      currentValue: value,
      options: [
        { group: "levels", name: "Levels", options: [{ value, name: value }] },
      ],
    },
  ];
}
const advertisements: Record<string, object> = {
  efforts: { configOptions: effortSnapshot(standard.value) },
  "effort-failure": { configOptions: effortSnapshot(standard.value) },
  grouped: { ...legacy, ...modern },
  legacy,
  empty,
  "no-advertisement": {},
  "modes-only": { modes: legacy.modes },
};

function send(id: number, reply: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
}

log(`spawn ${process.cwd()}`);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  log(method === "session/new" ? `${method} ${params.cwd}` : method);
  if (method === "initialize") {
    send(id, { result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === "session/new") {
    if (scenario === "stall") {
      log(
        `waiting ${process.pid} marker=${process.env.TAUBE_TEST_PROBE_MARKER ?? "absent"}`,
      );
      continue;
    }
    if (scenario === "auth-required") {
      send(id, { error: { code: -32000, message: "Authentication required" } });
    } else {
      send(id, {
        result: {
          sessionId,
          ...advertisements[scenario],
        },
      });
    }
  } else if (method === "session/set_model" && scenario === "legacy") {
    send(id, { result: { currentModelId: params.modelId } });
  } else if (
    method === "session/set_config_option" &&
    params.configId === selectorId
  ) {
    if (scenario === "effort-failure" && params.value === fast.value) {
      send(id, { error: { code: -32602, message: "Failed model switch" } });
      continue;
    }
    selectorId = `model-after-${params.value}`;
    const configOptions = effortSnapshot(params.value);
    if (params.value === standard.value) {
      writeSync(
        1,
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions },
          },
        })}\n`,
      );
      send(id, { result: {} });
    } else {
      send(id, { result: { configOptions } });
    }
  } else if (id !== undefined) {
    send(id, {
      error: { code: -32601, message: "Unexpected fixture request" },
    });
  }
}
