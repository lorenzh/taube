import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { client, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import { adapterOutput, stopAdapter } from "./acp-process.ts";
import {
  type Adapter,
  PathInitializationError,
  resolveAdapter,
} from "./adapter.ts";
import {
  advertisedEffort,
  advertisedModeIds,
  advertisedModelIds,
  GenericAcpClient,
} from "./direct-session.ts";
import type { Target } from "./targets.ts";

const discoveryTimeout = 15_000;

async function probeSession(
  adapter: Adapter,
  cwd: string,
  failure: PromiseWithResolvers<never>,
  target: Target,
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
    // Commands arrive as notifications, sometimes just after session/new.
    const earlyCommands = new Map<string, string[]>();
    const announced = Promise.withResolvers<string[]>();
    let sessionId: string | undefined;
    const connection = client()
      .onNotification("session/update", ({ params }) => {
        if (params.update.sessionUpdate === "available_commands_update") {
          const names = params.update.availableCommands.map(
            (command) => command.name,
          );
          if (sessionId === undefined)
            earlyCommands.set(params.sessionId, names);
          else if (params.sessionId === sessionId) announced.resolve(names);
        }
      })
      .connect(
        ndJsonStream(Writable.toWeb(child.stdin), adapterOutput(child.stdout)),
      );
    const acp = new GenericAcpClient(connection.agent);
    try {
      const session = await Promise.race([
        acp.openSession(cwd),
        failure.promise,
      ]);
      sessionId = session.sessionId;
      let commandNames = earlyCommands.get(sessionId) ?? null;
      if (commandNames === null && !target.effortOption)
        commandNames = await Promise.race([
          announced.promise,
          delay(250, null, { ref: false }),
          failure.promise,
        ]);
      return { session, commandNames };
    } catch (error) {
      if (adapter.source === "path" && !acp.initialized)
        throw new PathInitializationError(adapter, target, error);
      throw error;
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

function sessionSurfaces(
  target: Target,
  { session, commandNames }: Awaited<ReturnType<typeof probeSession>>,
) {
  const modeIds = advertisedModeIds(session);
  return !target.effortOption
    ? {
        modeIds: modeIds ?? null,
        configOptions: session.configOptions ?? null,
        agentCapabilities: session.agentCapabilities ?? null,
        commandNames,
        ...advertisedEffort(session, target),
      }
    : { modeIds };
}

export async function discoverModels(
  target: Target,
  cwd: string,
  signal?: AbortSignal,
) {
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
  let source: Adapter["source"] | "unavailable" = "unavailable";
  let details: ReturnType<typeof sessionSurfaces> | undefined;
  try {
    signal?.throwIfAborted();
    const adapter = await Promise.race([
      resolveAdapter(target, directory),
      failure.promise,
    ]);
    source = adapter.source;
    signal?.throwIfAborted();
    if (source === "pinned-npx")
      return {
        source,
        modelIds: null,
        modelError: `Model discovery requires a local adapter. Run taube install ${target.id} npx or configure literal argv.`,
      };
    modelError = "Could not open an ACP session to discover model IDs.";
    const probe = await probeSession(adapter, directory, failure, target);
    details = sessionSurfaces(target, probe);
    const { session } = probe;
    modelError = "The adapter returned invalid model metadata.";
    const modelIds = advertisedModelIds(session);
    return modelIds === null
      ? {
          source,
          ...details,
          modelIds,
          modelError: "The adapter did not advertise model IDs.",
        }
      : { source, ...details, modelIds };
  } catch (error) {
    if (signal?.aborted) modelError = "Model discovery was interrupted.";
    else if (error instanceof PathInitializationError)
      modelError = error.message;
    else if (error === timeoutError) modelError = timeoutError.message;
    else if (!target.effortOption && error instanceof RequestError)
      modelError = `ACP error ${error.code}: ${error.message}`;
    else if (error instanceof RequestError && error.code === -32000)
      modelError = `Authentication required. Sign in to ${target.id}.`;
    else if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
      modelError =
        "Could not start the adapter. Check the launcher and working directory.";
    else if (
      (!target.effortOption ||
        target.configError ||
        source === "unavailable") &&
      error instanceof Error
    )
      modelError = error.message;
    return { source, ...details, modelIds: null, modelError };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
