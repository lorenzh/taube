import {
  type AgentCapabilities,
  type ClientContext,
  type McpServer,
  type NewSessionResponse,
  PROTOCOL_VERSION,
  RequestError,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import manifest from "../package.json" with { type: "json" };
import type {
  CallerTool,
  DispatchDefaults,
  PermissionMode,
  Selection,
  SelectionConfigIds,
  SessionRecord,
} from "./contract.ts";
import { checkTransports } from "./dispatch/mcp-servers.ts";
import type { FollowUpSource } from "./dispatch/request-receipt.ts";
import { DispatchError } from "./dispatch-error.ts";
import { ModeError } from "./permission.ts";
import type { DispatchProvenance } from "./sessions.ts";
import { isRecord } from "./shared/record.ts";
import type { Target } from "./targets.ts";

export type DirectOptions = DispatchProvenance & {
  mcpServers?: McpServer[];
  requiredCallerTools?: readonly CallerTool[];
  questionDeadlineMs?: number;
  origin?: SessionRecord["origin"];
  workflow?: SessionRecord["workflow"];
  installedOnly?: boolean;
  group?: SessionRecord["group"];
  memberId?: string;
  worktreeSnapshot?: Pick<
    NonNullable<SessionRecord["worktree"]>,
    "base" | "baseRef" | "dirtyAtStart"
  >;
  queueTimeoutMs?: number;
  remote?: boolean;
  replayBinding?: string;
  routeGeneration?: string;
  remoteAnswers?: true;
  sshForwarded?: boolean;
  repository?: { url: string; ref: string; host?: string };
  setup?: string;
  allowProjectLauncher?: boolean;
  // Populated only by a receiver that has verified the transferred commit.
  verifiedTransfer?: import("./worktrees/local-transfer.ts").Transfer;
  followUp?: { selector: string; source: FollowUpSource };
  reservedQueueSeq?: number;
  worktree?: string;
  worktreeBase?: string;
  prompt?: string;
  relayResult?: boolean;
  resultFile?: string;
  promptFile?: string;
  output?: "text" | "json";
  cwd?: string;
  model?: string;
  effort?: string;
  acceptEdits?: boolean;
  mode?: string;
  dispatchDefaults?: DispatchDefaults;
  interruptNote?: boolean;
  permissionMode?: PermissionMode;
  allowances?: string[];
  dispatcher?: string | null;
  requestId?: string;
  requestIdScope?: "caller-project";
  resume?: {
    setup?: SessionRecord["setup"];
    worktree?: SessionRecord["worktree"];
    sourceId: string;
    sourceTarget: string;
    sourceTargetId?: string;
    sourceSelection?: Selection;
    acpSessionId: string;
    selectionConfigIds?: SelectionConfigIds;
    sourceStatus: "completed" | "failed" | "interrupted";
    launcher?: SessionRecord["launcher"];
  };
};

// Older adapters advertise this extension in session/new.
type LegacyModels = {
  models?: { currentModelId?: string; availableModels?: { modelId: string }[] };
};
type ModelMetadata = LegacyModels & Pick<NewSessionResponse, "configOptions">;

export interface AcpClient {
  openSession(
    cwd: string,
    acpSessionId?: string,
  ): Promise<
    NewSessionResponse &
      LegacyModels & { agentCapabilities?: AgentCapabilities | null }
  >;
}
function sessionOpenMethod(
  id: string | undefined,
  capabilities: AgentCapabilities | null | undefined,
) {
  if (id === undefined) return "session/new";
  return capabilities?.loadSession === true ? "session/load" : "session/resume";
}

async function openWithRegistration<T>(
  open: (servers: McpServer[]) => Promise<T>,
  servers: McpServer[],
  onRejected?: (code: number) => void,
) {
  try {
    return await open(servers);
  } catch (error) {
    // Retry only an explicit registration parameter rejection, before any prompt.
    if (
      !servers.length ||
      !(error instanceof RequestError) ||
      error.code !== -32602
    )
      throw error;
    onRejected?.(error.code);
    return open([]);
  }
}

export class GenericAcpClient implements AcpClient {
  private agent: ClientContext;
  initialized = false;
  private readonly servers: McpServer[];
  constructor(agent: ClientContext, servers: McpServer[] = []) {
    this.servers = servers;
    this.agent = agent;
  }
  async initialize() {
    const init = await this.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    if (init?.protocolVersion !== PROTOCOL_VERSION)
      throw new Error(
        `Unsupported ACP protocol version: ${init?.protocolVersion}.`,
      );
    this.initialized = true;
    return init;
  }
  private openingFailed(error: unknown): never {
    if (!this.servers.length || !(error instanceof RequestError)) throw error;
    // Both message and data can echo credentials. Rebuild known errors so
    // dispatch can still recognize auth failures and invalidate cached auth.
    switch (error.code) {
      case -32000:
        throw RequestError.authRequired();
      case -32002:
        throw RequestError.resourceNotFound();
      case -32800:
        throw RequestError.requestCancelled();
      case -32603:
        throw RequestError.internalError();
      case -32601:
        throw new RequestError(error.code, "Method not found");
      case -32600:
        throw RequestError.invalidRequest();
      case -32700:
        throw RequestError.parseError();
      default:
        throw new DispatchError(
          "Adapter rejected the session with external MCP servers.",
          { code: "mcp_registration_failed" },
        );
    }
  }
  async newSession(cwd: string, mcpServers: McpServer[] = []) {
    const session = await this.agent.request("session/new", {
      cwd,
      mcpServers: [...this.servers, ...mcpServers],
    });
    if (typeof session?.sessionId !== "string" || !session.sessionId)
      throw new Error("The adapter did not return an ACP session ID.");
    return session;
  }
  async openSession(
    cwd: string,
    acpSessionId?: string,
    advertise?: (
      capabilities: AgentCapabilities | null | undefined,
      profile: AcpRegistrationProfile,
    ) => McpServer[] | Promise<McpServer[]>,
    rejected?: (code: number) => void,
    workflow = false,
  ) {
    const init = await this.initialize();
    const capabilities = init.agentCapabilities;
    checkTransports(this.servers, capabilities);
    const method = sessionOpenMethod(acpSessionId, capabilities);
    const mcpServers =
      (await advertise?.(capabilities, {
        ...init.agentInfo,
        entryPoint: method,
        protocolVersion: init.protocolVersion,
        sdkVersion: manifest.dependencies["@agentclientprotocol/sdk"],
      })) ?? [];
    if (acpSessionId !== undefined) {
      if (
        method === "session/resume" &&
        !capabilities?.sessionCapabilities?.resume
      )
        throw new DispatchError(
          "The adapter does not support session/load or session/resume.",
          { code: "load_unsupported" },
        );
      const loaded = await openWithRegistration(
        (servers) =>
          this.agent.request(
            method === "session/load" ? "session/load" : "session/resume",
            {
              cwd,
              mcpServers: [...this.servers, ...servers],
              sessionId: acpSessionId,
            },
          ),
        mcpServers,
        rejected,
      ).catch((error: unknown) => {
        if (error instanceof RequestError && error.code === -32601)
          throw new DispatchError(
            this.servers.length
              ? "Adapter does not support loading the requested session."
              : error.message,
            {
              code: "load_unsupported",
              acpErrorCode: error.code,
            },
          );
        return this.openingFailed(error);
      });
      if (workflow) verifyLoadedIdentity(loaded, acpSessionId, method);
      return {
        ...loaded,
        sessionId: acpSessionId,
        agentCapabilities: init.agentCapabilities,
        agentInfo: init.agentInfo,
      };
    }
    const session = await openWithRegistration(
      (servers) => this.newSession(cwd, servers),
      mcpServers,
      rejected,
    ).catch((error) => this.openingFailed(error));
    return {
      ...session,
      agentCapabilities: init.agentCapabilities,
      agentInfo: init.agentInfo,
    };
  }
}

function verifyLoadedIdentity(
  result: unknown,
  expected: string,
  method: string,
) {
  // ACP allows a void session/load response, encoded as a successful null
  // result by the SDK. It still acknowledges the request for the expected ID.
  if (result === null && method === "session/load") return;
  if (
    !isRecord(result) ||
    ("sessionId" in result && result.sessionId !== expected)
  )
    throw new DispatchError("ACP did not confirm the requested conversation.", {
      code: "load_unsupported",
    });
}

export type AcpRegistrationProfile = {
  name?: string;
  version?: string;
  entryPoint: string;
  protocolVersion: number;
  sdkVersion: string;
};

function modelSelector(options: SessionConfigOption[]) {
  return (
    options.find((option) => option.id === "model") ??
    options.find((option) => option.category === "model")
  );
}

function effortSelector(options: SessionConfigOption[]) {
  return (
    options.find((option) => option.category === "thought_level") ??
    options.find(
      (option) =>
        option.category == null &&
        (option.id === "reasoning_effort" || option.id === "effort"),
    )
  );
}

function currentId(value: unknown) {
  return typeof value === "string" && value.trim() ? value : null;
}

function currentValue(selector: SessionConfigOption | undefined) {
  return selector?.type === "select" ? currentId(selector.currentValue) : null;
}

function modeSelector(options: SessionConfigOption[], id?: string) {
  return options.find(
    (option) =>
      (id === undefined || option.id === id) &&
      (option.category === "mode" ||
        (option.id === "mode" && option.category == null)),
  );
}

function optionValues(option: SessionConfigOption) {
  if (option.type !== "select") return null;
  return option.options.flatMap((entry) =>
    "group" in entry
      ? entry.options.map((choice) => choice.value)
      : [entry.value],
  );
}

export function advertisedEffort(session: NewSessionResponse) {
  try {
    const selector = effortSelector(session.configOptions ?? []);
    if (selector)
      return { effortOption: selector.id, effortIds: optionValues(selector) };
  } catch {
    // Malformed effort metadata must not hide valid models.
  }
  return { effortIds: null };
}

export function currentModelId(session: ModelMetadata) {
  return (
    currentValue(modelSelector(session.configOptions ?? [])) ??
    currentId(session.models?.currentModelId)
  );
}
export function advertisedModelIds(session: ModelMetadata) {
  const selector = modelSelector(session.configOptions ?? []);
  const values = selector
    ? optionValues(selector)
    : session.models?.availableModels?.map((choice) => choice.modelId);
  if (!values) return null;
  // The SDK exposes typed responses, but peers can send malformed metadata.
  if (!values.every((id) => typeof id === "string" && id.trim()))
    throw new Error("The adapter returned invalid model IDs.");
  return [...new Set(values)];
}

export function advertisedModeIds(session: NewSessionResponse) {
  // Mode metadata is optional. A malformed mode list must not hide valid models.
  try {
    const options = session.configOptions ?? [];
    const selector = modeSelector(options);
    const values =
      (selector && optionValues(selector)) ??
      session.modes?.availableModes.map((mode) => mode.id);
    if (values?.every((id) => typeof id === "string" && id.trim()))
      return [...new Set(values)];
  } catch {
    // Omit mode IDs when the peer sends invalid metadata.
  }
}

function selectionError(
  flag: "model" | "effort",
  value: string,
  message: string,
  acpErrorCode?: number,
) {
  return new DispatchError(
    message,
    flag === "model"
      ? { code: "model_unavailable", model: value, acpErrorCode }
      : { code: "effort_unavailable", effort: value, acpErrorCode },
  );
}

function setterFailure(
  error: unknown,
  flag: "model" | "effort",
  value: string,
): never {
  if (error instanceof RequestError && error.code !== -32000)
    throw selectionError(flag, value, error.message, error.code);
  throw error;
}

function verifyValue(
  flag: "model" | "effort",
  requested: string | null,
  confirmed: string | null,
  restore = false,
) {
  if (restore && requested !== null && confirmed !== requested) {
    const observed =
      confirmed === null
        ? "did not confirm a value"
        : `confirmed ${JSON.stringify(confirmed)}`;
    throw selectionError(
      flag,
      requested,
      `The adapter ${observed} while restoring the source ${flag} ${JSON.stringify(requested)}.`,
    );
  }
  if (requested !== null && confirmed !== null && confirmed !== requested)
    throw selectionError(
      flag,
      requested,
      `Requested --${flag} ${requested}, but the adapter confirmed ${confirmed}.`,
    );
}

export function verifySelection(
  { requested, confirmed }: Selection,
  restore = false,
  workflowTarget?: string,
) {
  for (const key of ["model", "effort"] as const) {
    const value = requested[key];
    if (workflowTarget && value !== null && confirmed[key] === null)
      throw selectionError(
        key,
        value,
        `${workflowTarget} did not confirm workflow ${key} ${JSON.stringify(value)}. Choose an advertised value.`,
      );
    verifyValue(key, value, confirmed[key], restore);
  }
}

function selectorConfigIds(options: SessionConfigOption[]) {
  const modelOption = modelSelector(options);
  const effortOption = effortSelector(options);
  const model = modelOption?.type === "select" ? modelOption.id : undefined;
  const effort = effortOption?.type === "select" ? effortOption.id : undefined;
  return model || effort ? { model, effort } : undefined;
}

function unadvertisedModel(
  model: string,
  ids: string[] | null,
  target: Target,
) {
  const hint = ids?.length
    ? `Advertised models: ${ids.map((id) => JSON.stringify(id)).join(", ")}.`
    : `Run taube surfaces ${target.id} --models in the dispatch working directory.`;
  return selectionError(
    "model",
    model,
    `The adapter does not advertise --model ${JSON.stringify(model)}. ${hint}`,
  );
}

function unadvertisedEffort(
  effort: string,
  selector: SessionConfigOption | undefined,
  ids: string[] | null,
  target: Target,
) {
  let hint = "The effort option advertises no values.";
  if (!selector) {
    hint = `The adapter advertises no effort option. Run taube surfaces ${target.id} --models in the dispatch working directory.`;
  } else if (ids?.length) {
    hint = `Advertised efforts: ${ids.map((id) => JSON.stringify(id)).join(", ")}.`;
  }
  return selectionError(
    "effort",
    effort,
    `The adapter does not advertise --effort ${JSON.stringify(effort)}. ${hint}`,
  );
}

type Report = (confirmed: Selection["confirmed"]) => Promise<void>;

export function sessionConfiguration(
  session: NewSessionResponse & LegacyModels,
  target: Target,
  priorConfigIds?: SelectionConfigIds,
) {
  let options = session.configOptions ?? [];
  // Reuse a known setter on the same conversation only when load omitted the
  // selectors. Its response still has to confirm the requested selection.
  let fallbackIds = session.configOptions == null ? priorConfigIds : undefined;
  let configIds = fallbackIds;
  let legacyModel: string | null = null;
  let effectiveMode = currentId(session.modes?.currentModeId);
  let modeConfigId: string | undefined;
  function applyOptions(
    snapshot: SessionConfigOption[] | null | undefined,
    currentModelId?: string | null,
  ) {
    options = snapshot ?? [];
    if (snapshot) {
      configIds = selectorConfigIds(options);
      fallbackIds = undefined;
    }
    const mode = modeSelector(options, modeConfigId);
    if (mode || modeConfigId !== undefined) effectiveMode = currentValue(mode);
    const selector = modelSelector(options);
    // A modern model selector supersedes legacy state from an earlier reply.
    if (selector) legacyModel = null;
    else if (currentModelId !== undefined) legacyModel = currentModelId;
    return {
      model: currentValue(selector) ?? currentModelId ?? legacyModel,
      effort: currentValue(effortSelector(options)),
    };
  }
  async function selectOption(
    agent: ClientContext,
    configId: string,
    value: string,
  ) {
    const before = options;
    const result = await agent.request("session/set_config_option", {
      sessionId: session.sessionId,
      configId,
      value,
    });
    // A session/update can supply the fresh snapshot before a bare acknowledgement.
    return applyOptions(
      result?.configOptions ?? (options === before ? undefined : options),
    );
  }
  async function selectLegacyModel(agent: ClientContext, modelId: string) {
    const before = options;
    legacyModel = null;
    const result = await agent.request<
      ModelMetadata & { currentModelId?: string }
    >("session/set_model", { sessionId: session.sessionId, modelId });
    legacyModel = currentId(
      result?.models?.currentModelId ?? result?.currentModelId,
    );
    if (result?.configOptions || before !== options)
      return applyOptions(result?.configOptions ?? options, legacyModel);
    // Keep advertised effort choices for a later setter. The pre-switch
    // defaults cannot confirm the state of the newly selected model.
    return { model: legacyModel, effort: null };
  }
  async function configureModel(
    agent: ClientContext,
    model: string,
    report: Report,
    restore: boolean,
  ) {
    const ids = advertisedModelIds({
      configOptions: options,
      models: session.models,
    });
    const remembered = ids == null ? fallbackIds?.model : undefined;
    if (!ids?.includes(model) && !remembered)
      throw unadvertisedModel(model, ids, target);
    const configId = modelSelector(options)?.id ?? remembered;
    const confirmed = await (configId
      ? selectOption(agent, configId, model)
      : selectLegacyModel(agent, model)
    ).catch((error) => setterFailure(error, "model", model));
    await report(confirmed);
    verifyValue("model", model, confirmed.model, restore);
    return confirmed;
  }
  async function configureEffort(
    agent: ClientContext,
    effort: string,
    report: Report,
    restore: boolean,
  ) {
    const selector = effortSelector(options);
    const configId = selector?.id ?? fallbackIds?.effort;
    const ids = selector ? optionValues(selector) : null;
    if (!configId || (selector && !ids?.includes(effort)))
      throw unadvertisedEffort(effort, selector, ids, target);
    const confirmed = await selectOption(agent, configId, effort).catch(
      (error) => setterFailure(error, "effort", effort),
    );
    await report(confirmed);
    if (restore) verifyValue("effort", effort, confirmed.effort, restore);
  }
  async function setMode(
    agent: ClientContext,
    selector: SessionConfigOption | undefined,
    modeId: string,
  ) {
    try {
      if (selector) {
        const result = await agent.request("session/set_config_option", {
          sessionId: session.sessionId,
          configId: selector.id,
          value: modeId,
        });
        return result?.configOptions;
      } else {
        await agent.request("session/set_mode", {
          sessionId: session.sessionId,
          modeId,
        });
      }
    } catch (error) {
      throw new ModeError(
        "mode_unconfirmed",
        error instanceof RequestError ? error.code : undefined,
        modeId,
      );
    }
  }
  async function confirmMode(
    snapshot: SessionConfigOption[] | null | undefined,
    modeId: string,
    configOnly: boolean,
    report: Report,
  ) {
    if (
      configOnly &&
      currentValue(modeSelector(snapshot ?? [], "mode")) !== modeId
    )
      throw new ModeError("mode_unconfirmed", undefined, modeId);
    if (snapshot) {
      const reported = currentValue(modeSelector(snapshot, modeConfigId));
      if (effectiveMode !== null && effectiveMode !== reported)
        throw new ModeError("mode_unconfirmed", undefined, modeId);
      await report(applyOptions(snapshot));
    }
    if (effectiveMode !== modeId)
      throw new ModeError("mode_unconfirmed", undefined, modeId);
  }
  return {
    get configIds() {
      return configIds;
    },
    initial: applyOptions(
      session.configOptions,
      currentId(session.models?.currentModelId),
    ),
    applyOptions,
    modeChanged(mode: string) {
      effectiveMode = mode;
    },
    get effectiveMode() {
      return effectiveMode;
    },
    verifyMode(expected?: string) {
      if (effectiveMode !== expected)
        throw new ModeError("mode_unconfirmed", undefined, expected);
    },
    async configureMode(
      agent: ClientContext,
      report: Report,
      modeId: string,
      strict: boolean,
    ) {
      const configOnly =
        strict && (modeId === "workspace-write" || modeId === "read-only");
      const selector = modeSelector(options, configOnly ? "mode" : undefined);
      const offered = configOnly
        ? advertisedModeIds({
            ...session,
            modes: null,
            configOptions: selector ? [selector] : [],
          })
        : advertisedModeIds({ ...session, configOptions: options });
      if (!offered?.includes(modeId)) {
        if (strict) throw new ModeError("mode_unavailable", undefined, modeId);
        return `The adapter does not advertise mode ${modeId}; keeping the adapter default.`;
      }
      // Only a fresh effective value from the setter or a session update
      // can confirm this request, including when the initial value matched.
      effectiveMode = null;
      modeConfigId = selector?.id;
      const snapshot = await setMode(agent, selector, modeId);
      await confirmMode(snapshot, modeId, configOnly, report);
    },
    async configure(
      agent: ClientContext,
      { requested: { model, effort }, confirmed: loaded }: Selection,
      report: Report,
      restore = false,
      latest = false,
    ) {
      let confirmed = loaded;
      if (model !== null && (!(restore || latest) || confirmed.model !== model))
        confirmed = await configureModel(agent, model, report, restore);
      if (effort !== null && (!restore || confirmed.effort !== effort))
        await configureEffort(agent, effort, report, restore);
    },
  };
}
