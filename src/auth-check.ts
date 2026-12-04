import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { client, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import {
  adapterOutput,
  shutdownGrace,
  spawnAdapter,
  stopAdapter,
} from "./acp-process.ts";
import {
  type Adapter,
  PathInitializationError,
  resolveAdapter,
} from "./adapter.ts";
import { recordAuth } from "./auth-state.ts";
import { GenericAcpClient } from "./direct-session.ts";
import { findTarget, type Target } from "./targets.ts";

export const DEFAULT_AUTH_PROBE_TIMEOUT_MS = 30_000;

function finalState(reply: unknown) {
  const state =
    reply && typeof reply === "object" && "state" in reply
      ? reply.state
      : undefined;
  if (
    state === "authenticated" ||
    state === "unauthenticated" ||
    state === "not_required"
  )
    return state;
}

async function probeAdapter(
  target: Target,
  adapter: Adapter,
  cwd: string,
  failure: PromiseWithResolvers<never>,
) {
  const id = target.typedId ?? target.id;
  const { child, finishStderr } = spawnAdapter(adapter, cwd);
  let completed = false;
  const exitError = (status: number) =>
    new Error(
      `Could not check ${id} authentication: adapter exited with status ${status}.`,
    );
  const exited = new Promise<void>((done) => {
    child.once("exit", (status) => {
      done();
      if (status !== null)
        void delay(shutdownGrace, undefined, { ref: false }).then(() =>
          failure.reject(exitError(status)),
        );
    });
    child.once("error", (error) => {
      failure.reject(error);
      done();
    });
  });
  child.stdin.on("error", failure.reject);
  child.stdout.on("error", failure.reject);
  try {
    const updated =
      Promise.withResolvers<NonNullable<ReturnType<typeof finalState>>>();
    let queryingStatus = false;
    const onStatus = ({ params }: { params: unknown }) => {
      const state = finalState(params);
      if (queryingStatus && state) updated.resolve(state);
    };
    const connection = client()
      .onNotification("auth/status_update", (params) => params, onStatus)
      .onNotification("_auth/status_update", (params) => params, onStatus)
      .connect(
        ndJsonStream(Writable.toWeb(child.stdin), adapterOutput(child.stdout)),
      );
    const acp = new GenericAcpClient(connection.agent);
    const observe = async () => {
      const { agentCapabilities } = await acp.initialize();
      const auth = agentCapabilities?.auth;
      // SDK 1.9.0 does not type this preview capability or method.
      if (
        auth &&
        typeof auth === "object" &&
        "status" in auth &&
        auth.status != null
      ) {
        queryingStatus = true;
        const reply = await connection.agent.request("auth/status", {});
        const state =
          finalState(reply) ??
          (await Promise.race([
            updated.promise,
            delay(5000, undefined, { ref: false }),
            connection.closed.then(() => {
              throw new Error(
                "The adapter closed before reporting its authentication status.",
              );
            }),
            failure.promise,
          ]));
        if (state) return { state, method: "auth/status" } as const;
      }
      let sessionId: string;
      try {
        ({ sessionId } = await acp.newSession(cwd));
      } catch (error) {
        if (error instanceof RequestError && error.code === -32000)
          return { state: "unauthenticated", method: "session/new" } as const;
        throw error;
      }
      if (agentCapabilities?.sessionCapabilities?.close) {
        await connection.agent
          .request("session/close", { sessionId })
          .catch(() => {
            // The session opened. Process teardown still runs if close fails.
          });
      }
      return { state: "unknown", method: "session/new" } as const;
    };
    try {
      const result = await Promise.race([observe(), failure.promise]);
      completed = true;
      return result;
    } catch (error) {
      // The pipe can close before Node reports the child's exit status.
      await Promise.race([exited, delay(shutdownGrace)]);
      const cause = child.exitCode !== null ? exitError(child.exitCode) : error;
      if (adapter.source === "path" && !acp.initialized)
        throw new PathInitializationError(adapter, target, cause);
      throw cause;
    } finally {
      connection.close();
    }
  } finally {
    try {
      await stopAdapter(child, exited);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      await finishStderr(!completed);
    }
  }
}

export async function checkAuth(
  id: string,
  timeoutMs = DEFAULT_AUTH_PROBE_TIMEOUT_MS,
) {
  const cwd = process.cwd();
  const failure = Promise.withResolvers<never>();
  const controller = new AbortController();
  let invocation = "ACP adapter resolution";
  const timeout = () =>
    setTimeout(() => {
      failure.reject(
        new Error(
          `Could not check ${id} authentication: \`${invocation}\` did not finish within ${timeoutMs / 1000} s.`,
        ),
      );
    }, timeoutMs);
  let deadline = timeout();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const onSignal = (signal: NodeJS.Signals) => {
    const error = new Error(`Interrupted (${signal}).`);
    controller.abort(error);
    failure.reject(error);
  };
  for (const signal of signals) process.on(signal, onSignal);
  try {
    const target = await Promise.race([
      findTarget(id, { required: true }),
      failure.promise,
    ]);
    if (!target)
      throw new Error(
        `Unknown target ${JSON.stringify(id)}. See taube surfaces.`,
      );
    clearTimeout(deadline);
    const adapter = await resolveAdapter(target, cwd, {
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    invocation = [adapter.command, ...adapter.args].join(" ");
    deadline = timeout();
    const { state, method } = await probeAdapter(target, adapter, cwd, failure);
    return {
      target: target.id,
      ...(await recordAuth(target.id, state, method, target.registryId)),
    };
  } finally {
    clearTimeout(deadline);
    for (const signal of signals) process.off(signal, onSignal);
  }
}
