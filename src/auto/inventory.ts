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
type Inventory = {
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
    options.find((option) => option.id === "model") ??
    options.find((option) => option.category === "model")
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
  if (!validIds(ids)) throw new Error("Invalid effort IDs.");
  return [...new Set(ids)];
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
  let options: SessionConfigOption[] = [];
  await probeSession(
    adapter,
    cwd,
    failure,
    async (agent) => {
      const session = await openSession(agent, cwd);
      sessionId = session.sessionId;
      options = session.configOptions ?? [];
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
        try {
          const before = options;
          const selector = modelSelector(options);
          const response: ModelSwitchResponse | null = selector
            ? await agent.request("session/set_config_option", {
                sessionId,
                configId: selector.id,
                value: model,
              })
            : await agent.request<ModelSwitchResponse>("session/set_model", {
                sessionId,
                modelId: model,
              });
          // A bare acknowledgement may follow a session/update containing the snapshot.
          options = response?.configOptions ?? options;
          const current = modelSelector(options);
          const confirmed =
            current?.type === "select"
              ? current.currentValue
              : (response?.models?.currentModelId ?? response?.currentModelId);
          if (confirmed && confirmed !== model)
            throw new Error("Model switch was not confirmed.");
          if (
            !response?.configOptions &&
            before === options &&
            (selector || effortIds(options, target).length)
          )
            throw new Error("Missing model configuration snapshot.");
          result.efforts[model] = effortIds(options, target);
        } catch {
          result.effortError =
            "Could not query the effort IDs for every model.";
        }
      }
    },
    (id, snapshot) => {
      if (id === sessionId) options = snapshot;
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
  } catch (error) {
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
    return { discovery, reason: "inventory_unavailable" };
  }
  if (path) await writeCache(directory, path, discovery);
  return { discovery };
}
