import type {
  ClientContext,
  NewSessionResponse,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";
import type { Target } from "./targets.ts";

export type DirectOptions = {
  cwd?: string;
  model?: string;
  effort?: string;
  dispatcher?: string | null;
};

// Older adapters advertise this extension in session/new.
type LegacyModels = {
  models?: { availableModels?: { modelId: string }[] };
};

async function setOption(
  agent: ClientContext,
  sessionId: string,
  option: SessionConfigOption | undefined,
  flag: string,
  value: string,
) {
  if (
    option?.type !== "select" ||
    !option.options.some((entry) =>
      "group" in entry
        ? entry.options.some((choice) => choice.value === value)
        : entry.value === value,
    )
  )
    throw new Error(`The adapter does not advertise --${flag} ${value}.`);
  const result = await agent.request("session/set_config_option", {
    sessionId,
    configId: option.id,
    value,
  });
  return result.configOptions;
}

export async function configureSession(
  agent: ClientContext,
  session: NewSessionResponse & LegacyModels,
  target: Target,
  { model, effort }: DirectOptions,
) {
  const { sessionId } = session;
  let options = session.configOptions ?? [];
  if (model) {
    const selector =
      options.find((option) => option.id === "model") ??
      options.find((option) => option.category === "model");
    if (
      !selector &&
      session.models?.availableModels?.some(
        (choice) => choice.modelId === model,
      )
    ) {
      await agent.request("session/set_model", { sessionId, modelId: model });
    } else {
      options = await setOption(agent, sessionId, selector, "model", model);
    }
  }
  if (effort) {
    const selector =
      options.find((option) => option.id === target.effortOption) ??
      options.find((option) => option.category === "thought_level");
    await setOption(agent, sessionId, selector, "effort", effort);
  }
}
