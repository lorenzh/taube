import { basename } from "node:path";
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
import { readAuth, recordAuth } from "./auth-state.ts";
import { GenericAcpClient } from "./direct-session.ts";
import { installedAdapter } from "./installed-target.ts";
import { targetIdPattern } from "./registry-overlay.ts";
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
  failure: PromiseWithResolvers<never>,
  attempting?: (method: "auth/status" | "session/new") => void,
) {
  const cwd = process.cwd();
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
        attempting?.("auth/status");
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
      attempting?.("session/new");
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
  const checkedAt = new Date().toISOString();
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
  let target: Target | undefined;
  let attempted: "session/new" | "auth/status" | null = null;
  try {
    target = await Promise.race([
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
    const { state, method } = await probeAdapter(
      target,
      adapter,
      failure,
      (next) => {
        attempted = next;
      },
    );
    return {
      target: target.id,
      ...(await recordAuth(target.id, state, method, {
        registryId: target.registryId,
        checkedAt,
      })),
    };
  } catch (error) {
    if (target)
      await recordAuth(target.id, "unknown", attempted, {
        registryId: target.registryId,
        checkedAt,
        failed: true,
      });
    throw error;
  } finally {
    clearTimeout(deadline);
    for (const signal of signals) process.off(signal, onSignal);
  }
}

// Host refreshes never materialize a package runner. Bound resolution as well
// as ACP startup, and let probeAdapter reap the child before a worker moves on.
async function refreshOne(id: string, deadline: number) {
  if (!targetIdPattern.test(id)) throw new Error("Invalid target ID");
  const checkedAt = new Date().toISOString();
  const failure = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => failure.reject(new Error("Auth timeout")),
    Math.max(0, deadline - Date.now()),
  );
  let target: Target | undefined;
  let method: "auth/status" | "session/new" | null = null;
  let result: Awaited<ReturnType<typeof probeAdapter>> | undefined;
  try {
    if (Date.now() >= deadline) throw new Error("Auth timeout");
    target = await Promise.race([
      findTarget(id, { required: true }),
      failure.promise,
    ]);
    if (!target) throw new Error("Unknown target");
    const cwd = process.cwd();
    const adapter = await Promise.race([
      installedAdapter(target, cwd),
      failure.promise,
    ]);
    if (Date.now() >= deadline) throw new Error("Auth timeout");
    // A configured literal argv can name a package runner even with localOnly.
    if (
      /^(?:npx|npm|uvx|uv|bunx|pnpm|yarn)(?:\.exe|\.cmd)?$/i.test(
        basename(adapter.command),
      )
    )
      throw new Error("Package runners are disabled during host checks");
    adapter.env = {
      ...adapter.env,
      npm_config_offline: "true",
      UV_OFFLINE: "1",
    };
    result = await probeAdapter(target, adapter, failure, (next) => {
      method = next;
    });
  } catch {
    // Persist the failed attempt without retaining adapter diagnostics.
  } finally {
    clearTimeout(timer);
  }
  const key = target?.id ?? id;
  await recordAuth(key, result?.state ?? "unknown", method, {
    registryId: target?.registryId,
    checkedAt,
    failed: !result,
  });
  return { id: key, ...(await readAuth(key, target?.registryId)) };
}

export async function refreshAuth(
  ids: string[],
  timeoutMs = DEFAULT_AUTH_PROBE_TIMEOUT_MS,
) {
  const deadline = Date.now() + timeoutMs;
  const pending = [...new Set(ids)];
  const results: Awaited<ReturnType<typeof refreshOne>>[] = [];
  let index = 0;
  async function worker() {
    while (index < pending.length) {
      const current = index++;
      results[current] = await refreshOne(pending[current], deadline);
    }
  }
  await Promise.all([worker(), worker()]);
  return results;
}
