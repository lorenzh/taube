import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import {
  type ClientContext,
  client,
  ndJsonStream,
  RequestError,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { adapterOutput, stopAdapter } from "./acp-process.ts";
import { type Adapter, resolveAdapter } from "./adapter.ts";
import {
  advertisedModeIds,
  advertisedModelIds,
  openSession,
} from "./direct-session.ts";
import type { Target } from "./targets.ts";

const discoveryTimeout = 15_000;

export type ModelDiscovery = {
  source: Adapter["source"] | "unavailable";
  modelIds: string[] | null;
  modeIds?: string[];
  modelError?: string;
};

export async function probeSession<T>(
  adapter: Adapter,
  cwd: string,
  failure: PromiseWithResolvers<never>,
  inspect: (agent: ClientContext, directory: string) => Promise<T>,
  onConfig?: (sessionId: string, options: SessionConfigOption[]) => void,
) {
  const child = spawn(adapter.command, adapter.args, {
    cwd,
    env: adapter.env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
    child.once("error", (error) => {
      failure.reject(error);
      done();
    });
  });
  child.stdin.on("error", failure.reject);
  child.stdout.on("error", failure.reject);
  try {
    const peer = client();
    if (onConfig)
      peer.onNotification("session/update", ({ params }) => {
        if (params.update.sessionUpdate === "config_option_update")
          onConfig(params.sessionId, params.update.configOptions);
      });
    const connection = peer.connect(
      ndJsonStream(Writable.toWeb(child.stdin), adapterOutput(child.stdout)),
    );
    try {
      return await Promise.race([
        inspect(connection.agent, cwd),
        failure.promise,
      ]);
    } finally {
      connection.close();
    }
  } finally {
    try {
      await stopAdapter(child, exited);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
    }
  }
}

export async function discoverModels(
  target: Target,
  cwd: string,
  signal?: AbortSignal,
): Promise<ModelDiscovery> {
  const directory = resolve(cwd);
  const failure = Promise.withResolvers<never>();
  const onAbort = () => failure.reject(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timeoutError = new Error("Model discovery timed out after 15 seconds.");
  const timer = setTimeout(
    () => failure.reject(timeoutError),
    discoveryTimeout,
  );
  let modelError =
    "Could not resolve the adapter. Check the launcher and .acpxrc.json.";
  let source: ModelDiscovery["source"] = "unavailable";
  let modeIds: string[] | undefined;
  try {
    signal?.throwIfAborted();
    const adapter = await Promise.race([
      resolveAdapter(target, directory),
      failure.promise,
    ]);
    source = adapter.source;
    signal?.throwIfAborted();
    modelError = "Could not open an ACP session to discover model IDs.";
    const session = await probeSession(
      adapter,
      directory,
      failure,
      openSession,
    );
    modeIds = advertisedModeIds(session);
    modelError = "The adapter returned invalid model metadata.";
    const modelIds = advertisedModelIds(session);
    return modelIds === null
      ? {
          source,
          modeIds,
          modelIds,
          modelError: "The adapter did not advertise model IDs.",
        }
      : { source, modeIds, modelIds };
  } catch (error) {
    if (signal?.aborted) modelError = "Model discovery was interrupted.";
    else if (error === timeoutError) modelError = timeoutError.message;
    else if (error instanceof RequestError && error.code === -32000)
      modelError = `Authentication required. Sign in to ${target.id}.`;
    else if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
      modelError =
        "Could not start the adapter. Check the launcher and working directory.";
    return { source, modeIds, modelIds: null, modelError };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
