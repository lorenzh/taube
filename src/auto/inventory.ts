import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  RequestError,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { type Adapter, resolveAdapter } from "../adapter.ts";
import {
  advertisedModeIds,
  advertisedModelIds,
  openSession,
} from "../direct-session.ts";
import { taubeHome } from "../home.ts";
import { type ModelDiscovery, probeSession } from "../model-discovery.ts";
import type { Target } from "../targets.ts";

const maxAge = 24 * 60 * 60 * 1000;
const probeTimeout = 60_000;

type EffortDiscovery = ModelDiscovery & {
  efforts: Record<string, string[] | null>;
  effortError?: string;
};
export type Inventory = {
  discovery: EffortDiscovery;
  reason?: "inventory_unavailable";
};
type InventoryOptions = {
  refresh?: boolean;
  signal?: AbortSignal;
  removeEnv?: string;
};

function validIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((id) => typeof id === "string" && id.trim())
  );
}

async function readCache(
  path: string,
  source: Adapter["source"],
): Promise<EffortDiscovery | undefined> {
  try {
    const { checkedAt, modelIds, modeIds, efforts } = JSON.parse(
      await readFile(path, "utf8"),
    );
    const age = Date.now() - checkedAt;
    if (
      Number.isFinite(checkedAt) &&
      age >= 0 &&
      age <= maxAge &&
      validIds(modelIds) &&
      (modeIds === undefined || validIds(modeIds)) &&
      efforts &&
      typeof efforts === "object" &&
      !Array.isArray(efforts) &&
      modelIds.every(
        (id) => Object.hasOwn(efforts, id) && validIds(efforts[id]),
      )
    ) {
      return { source, modelIds, modeIds, efforts };
    }
  } catch (error) {
    if (
      !(error instanceof SyntaxError || error instanceof TypeError) &&
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    )
      throw error;
  }
}

async function writeCache(
  directory: string,
  path: string,
  { modelIds, modeIds, efforts }: EffortDiscovery,
) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(
      temporary,
      JSON.stringify({ checkedAt: Date.now(), modelIds, modeIds, efforts }),
      { mode: 0o600, flag: "wx" },
    );
    await rename(temporary, path);
  } catch (error) {
    // A concurrent failed probe can retire the entire target directory.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function evictTarget(directory: string) {
  const retired = `${directory}.${randomUUID()}.tmp`;
  try {
    await rename(directory, retired);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await rm(retired, { recursive: true, force: true });
}

function modelSelector(options: SessionConfigOption[]) {
  return (
    options.find((option) => option?.id === "model") ??
    options.find((option) => option?.category === "model")
  );
}

type ModelSwitchResponse = {
  configOptions?: SessionConfigOption[] | null;
  currentModelId?: string;
  models?: { currentModelId?: string };
};

function effortIds(options: SessionConfigOption[], target: Target) {
  const selector =
    options.find((o) => o.id === target.effortOption) ??
    options.find((o) => o.category === "thought_level");
  if (!selector) return [];
  if (selector.type !== "select") throw new Error("Invalid effort selector.");
  const ids = selector.options.flatMap((entry) =>
    "group" in entry
      ? entry.options.map((choice) => choice.value)
      : [entry.value],
  );
  if (!validIds(ids) || !validIds([selector.currentValue]))
    throw new Error("Invalid effort IDs.");
  return [...new Set(ids)];
}

// Keep the last confirmed snapshot available to address the next switch.
function switchedOptions(
  model: string,
  previous: SessionConfigOption[],
  modern: boolean,
  response: ModelSwitchResponse,
  update: SessionConfigOption[] | undefined,
  target: Target,
): SessionConfigOption[] {
  if (!response || typeof response !== "object" || Array.isArray(response))
    throw new Error("Invalid model switch reply.");
  const snapshot = Object.hasOwn(response, "configOptions")
    ? response.configOptions
    : update;
  if (!modern) {
    if (
      (Object.hasOwn(response, "models") &&
        response.models?.currentModelId !== model) ||
      (Object.hasOwn(response, "currentModelId") &&
        response.currentModelId !== model)
    )
      throw new Error("Model switch was not confirmed.");
    if (snapshot === undefined && !effortIds(previous, target).length)
      return previous;
  }
  if (!Array.isArray(snapshot))
    throw new Error("Invalid configuration snapshot.");
  const current = modelSelector(snapshot);
  if (
    (modern || current) &&
    (current?.type !== "select" ||
      !validIds([current.id]) ||
      current.currentValue !== model)
  )
    throw new Error("Model switch was not confirmed.");
  return snapshot;
}

function confirmedEffortIds(
  snapshot: SessionConfigOption[],
  model: string,
  target: Target,
) {
  if (
    !snapshot.every(
      (o) =>
        o &&
        typeof o.id === "string" &&
        o.id.trim() &&
        (o.type === "select" || o.type === "boolean"),
    )
  )
    throw new Error("Invalid configuration snapshot.");
  const advertised = advertisedModelIds({ configOptions: snapshot });
  if (advertised && !advertised.includes(model))
    throw new Error("Model switch was not confirmed.");
  return effortIds(snapshot, target);
}

async function probeEfforts(
  adapter: Adapter,
  cwd: string,
  target: Target,
  result: EffortDiscovery,
  failure: PromiseWithResolvers<never>,
  signal: AbortSignal,
) {
  let sessionId: string;
  let update: SessionConfigOption[] | undefined;
  await probeSession(
    adapter,
    cwd,
    failure,
    async (agent) => {
      const session = await openSession(agent, cwd);
      sessionId = session.sessionId;
      let options = session.configOptions ?? [];
      let selector = modelSelector(options);
      if (
        selector &&
        (selector.type !== "select" ||
          !validIds([selector.id, selector.currentValue]))
      )
        throw new Error("Invalid initial model selector.");
      result.modeIds = advertisedModeIds(session);
      result.modelIds = advertisedModelIds(session);
      if (!result.modelIds) {
        result.modelError = "The adapter did not advertise model IDs.";
        result.effortError = result.modelError;
        return;
      }
      result.efforts = Object.fromEntries(
        result.modelIds.map((id) => [id, null]),
      );
      for (const model of result.modelIds) {
        signal.throwIfAborted();
        update = undefined;
        let response: ModelSwitchResponse;
        try {
          response = selector
            ? await agent.request("session/set_config_option", {
                sessionId,
                configId: selector.id,
                value: model,
              })
            : await agent.request<ModelSwitchResponse>("session/set_model", {
                sessionId,
                modelId: model,
              });
        } catch (error) {
          // A JSON-RPC error reply belongs to this model. A broken connection
          // invalidates the probe, including observations already collected.
          if (!(error instanceof RequestError)) throw error;
          result.effortError =
            "Could not query the effort IDs for every model.";
          continue;
        }
        try {
          const snapshot = switchedOptions(
            model,
            options,
            Boolean(selector),
            response,
            update,
            target,
          );
          // A confirmed switch can rename the selector even if its effort list is malformed.
          selector = modelSelector(snapshot);
          result.efforts[model] = confirmedEffortIds(snapshot, model, target);
          options = snapshot;
        } catch {
          result.effortError =
            "Could not query the effort IDs for every model.";
        }
      }
    },
    (id, snapshot) => {
      if (id === sessionId) update = snapshot;
    },
  );
}

// Auto dispatch uses cached successes. An explicit surfaces query always refreshes.
export async function getInventory(
  target: Target,
  cwd: string,
  settings: InventoryOptions = {},
): Promise<Inventory> {
  const directory = join(taubeHome(), "inventory", target.id);
  const worktree = resolve(cwd);
  const deadline = AbortSignal.timeout(probeTimeout);
  const signal = settings.signal
    ? AbortSignal.any([settings.signal, deadline])
    : deadline;
  const failure = Promise.withResolvers<never>();
  const onAbort = () => failure.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const discovery: EffortDiscovery = {
    source: "unavailable",
    modelIds: null,
    efforts: {},
  };
  let path: string | undefined;
  let unavailable = false;
  try {
    signal.throwIfAborted();
    const adapter = await Promise.race([
      resolveAdapter(target, worktree),
      failure.promise,
    ]);
    discovery.source = adapter.source;
    if (settings.removeEnv !== undefined)
      delete adapter.env[settings.removeEnv];
    if (adapter.source !== "worktree-override") {
      const key = JSON.stringify([
        adapter.command,
        adapter.args,
        adapter.env.CODEX_PATH ?? null,
      ]);
      path = join(
        directory,
        `${createHash("sha256").update(key).digest("hex")}.json`,
      );
      if (!settings.refresh) {
        const cached = await readCache(path, adapter.source);
        signal.throwIfAborted();
        if (cached) return { discovery: cached };
      }
    }
    await probeEfforts(adapter, worktree, target, discovery, failure, signal);
    signal.throwIfAborted();
  } catch (error) {
    unavailable = true;
    let message = "Could not open an ACP session to discover effort IDs.";
    if (signal.aborted)
      message = deadline.aborted
        ? "Effort discovery timed out after 60 seconds."
        : "Effort discovery was interrupted.";
    else if (discovery.source === "unavailable")
      message =
        "Could not resolve the adapter. Check the launcher and .acpxrc.json.";
    else if (error instanceof RequestError && error.code === -32000)
      message = `Authentication required. Sign in to ${target.id}.`;
    discovery.effortError = message;
    if (discovery.modelIds === null) discovery.modelError = message;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (discovery.effortError) {
    await evictTarget(directory);
    return unavailable || discovery.modelIds === null
      ? { discovery, reason: "inventory_unavailable" }
      : { discovery };
  }
  if (path) await writeCache(directory, path, discovery);
  return { discovery };
}
