import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { client, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import { adapterOutput, shutdownGrace, stopAdapter } from "./acp-process.ts";
import {
  type Adapter,
  PathInitializationError,
  resolveAdapter,
} from "./adapter.ts";
import {
  advertisedEffort,
  advertisedModeIds,
  advertisedModelIds,
  currentModelId,
  GenericAcpClient,
} from "./direct-session.ts";
import type { Target } from "./targets.ts";

const discoveryTimeout = 15_000;

type ExitStatus = {
  code: number | null;
  signal: NodeJS.Signals | null;
} | null;

// A pipe can close before the exit event. Check before cleanup sends a signal.
async function rejectEarlyExit(exited: Promise<ExitStatus>) {
  const status = await Promise.race([
    exited,
    delay(shutdownGrace, null, { ref: false }),
  ]);
  if (status?.signal)
    throw new Error(
      `The adapter was terminated by ${status.signal} before it opened an ACP session.`,
    );
  if (status?.code != null && status.code >= 0)
    throw new Error(
      `The adapter exited with status ${status.code} before it opened an ACP session.`,
    );
}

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
  const exited = new Promise<ExitStatus>((done) => {
    child.once("exit", (code, signal) => done({ code, signal }));
    child.once("error", (error) => {
      failure.reject(error);
      done(null);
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
      if (commandNames === null)
        commandNames = await Promise.race([
          announced.promise,
          delay(250, null, { ref: false }),
          failure.promise,
        ]);
      return { session, commandNames };
    } catch (error) {
      if (
        sessionId === undefined &&
        ((connection.signal.aborted && error === connection.signal.reason) ||
          error === child.stdin.errored ||
          error === child.stdout.errored)
      )
        await rejectEarlyExit(exited);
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

function sessionSurfaces({
  session,
  commandNames,
}: Awaited<ReturnType<typeof probeSession>>) {
  return {
    currentModelId: currentModelId(session),
    modeIds: advertisedModeIds(session) ?? null,
    configOptions: session.configOptions ?? null,
    agentCapabilities: session.agentCapabilities ?? null,
    commandNames,
    ...advertisedEffort(session),
  };
}

function discoveryError(error: unknown, timeoutError: Error, target: Target) {
  if (error instanceof PathInitializationError) return error.message;
  if (error === timeoutError) return timeoutError.message;
  if (error instanceof RequestError && error.code === -32000)
    return `ACP error ${error.code}: Authentication required. Sign in to ${target.id}.`;
  if (error instanceof RequestError)
    return `ACP error ${error.code}: ${error.message}`;
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
    return "Could not start the adapter. Check the launcher and working directory.";
  if (error instanceof Error) return error.message;
}

export async function discoverModels(
  target: Target,
  cwd: string,
  signal?: AbortSignal,
) {
  const directory = resolve(cwd);
  const failure = Promise.withResolvers<never>();
  const onAbort = () => failure.reject(signal?.reason);
  const timeoutError = new Error("Model discovery timed out after 15 seconds.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let modelError =
    "Could not resolve the adapter. Check the launcher and .acpxrc.json.";
  let source: Adapter["source"] | "unavailable" = "unavailable";
  let worktreeCommand: string | undefined;
  let installedVersion: string | undefined;
  let details: ReturnType<typeof sessionSurfaces> | undefined;
  try {
    signal?.throwIfAborted();
    const adapter = await resolveAdapter(target, directory, { signal });
    source = adapter.source;
    if (source === "worktree-override") worktreeCommand = adapter.command;
    installedVersion = adapter.installedVersion;
    signal?.throwIfAborted();
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => failure.reject(timeoutError), discoveryTimeout);
    modelError = "Could not open an ACP session to discover model IDs.";
    const probe = await probeSession(adapter, directory, failure, target);
    details = sessionSurfaces(probe);
    const { session } = probe;
    modelError = "The adapter returned invalid model metadata.";
    const modelIds = advertisedModelIds(session);
    return modelIds === null
      ? {
          source,
          worktreeCommand,
          installedVersion,
          ...details,
          modelIds,
          modelError: "The adapter did not advertise model IDs.",
        }
      : { source, worktreeCommand, installedVersion, ...details, modelIds };
  } catch (error) {
    modelError = signal?.aborted
      ? "Model discovery was interrupted."
      : (discoveryError(error, timeoutError, target) ?? modelError);
    return {
      source,
      worktreeCommand,
      installedVersion,
      ...details,
      modelIds: null,
      modelError,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
