import { type ChildProcess, execFile, spawn } from "node:child_process";
import { constants } from "node:os";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type StopReason,
} from "@agentclientprotocol/sdk";
import { resolveAdapter } from "./adapter.ts";
import { configureSession, type DirectOptions } from "./direct-session.ts";
import type { Target } from "./targets.ts";

const shutdownGrace = 300;

async function stopAdapter(child: ChildProcess, exited: Promise<unknown>) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      // Windows has no POSIX process groups. Terminate the tree while its root exists.
      await new Promise<void>((done) =>
        execFile(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          {
            timeout: 2000,
            windowsHide: true,
          },
          () => done(),
        ),
      );
      child.kill();
    }
    return;
  }
  // npm launchers may exit while their adapter or agent still owns a pipe.
  const group = -child.pid;
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(group, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  };
  if (signalGroup("SIGTERM")) {
    await Promise.race([
      exited,
      delay(shutdownGrace, undefined, { ref: false }),
    ]);
    signalGroup("SIGKILL");
  }
}

export async function runDirectAcp(
  target: Target,
  options: DirectOptions,
): Promise<number> {
  if (options.effort && !target.effortOption)
    throw new Error(
      "Cursor does not support a separate --effort setting. Use --model with an advertised Cursor model variant.",
    );
  const cwd = resolve(options.cwd ?? ".");
  const instruction = await text(process.stdin);
  if (!instruction.trim())
    throw new Error("Supply a non-empty instruction on stdin.");

  const adapter = await resolveAdapter(target, cwd);
  const child = spawn(adapter.command, adapter.args, {
    cwd,
    env: adapter.env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "inherit"],
  });
  const { promise: failed, reject: fail } = Promise.withResolvers<never>();
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
    child.once("error", (error) => {
      fail(error);
      done();
    });
  });
  let sessionId: string | undefined;
  let prompting = false;
  let interrupted: NodeJS.Signals | undefined;
  let permissionDenied = false;
  let graceTimer: NodeJS.Timeout | undefined;
  const failAfterGrace = (reason: Error) => {
    graceTimer ??= setTimeout(() => fail(reason), shutdownGrace);
  };

  let flushed = Promise.resolve();
  // Gate reads from the child on downstream writes. This also bounds queued
  // updates when the SDK consumes its NDJSON input faster than stdout drains.
  const bytes = child.stdout[Symbol.asyncIterator]();
  const input = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await flushed;
      const next = await bytes.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() {
      child.stdout.destroy();
    },
  });
  const connection = client()
    .onNotification("session/update", ({ params }) => {
      const { update } = params;
      if (
        prompting &&
        params.sessionId === sessionId &&
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text"
      ) {
        const chunk = update.content.text;
        flushed = new Promise<void>((done) => {
          process.stdout.write(chunk, (error) => {
            if (error) fail(error);
            done();
          });
        });
      }
    })
    .onRequest("session/request_permission", () => {
      permissionDenied = true;
      failAfterGrace(
        new Error(
          "The adapter requested permission during a non-interactive dispatch.",
        ),
      );
      return { outcome: { outcome: "cancelled" } };
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), input));
  const { agent } = connection;
  const onSignal = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    if (sessionId)
      void agent.notify("session/cancel", { sessionId }).catch(fail);
    failAfterGrace(new Error(`Interrupted (${signal})`));
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  process.stdout.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  let finished = false;
  const onExit = async () => {
    // A launcher can exit with its output still buffered or with a descendant
    // holding stdout open. Allow all in-flight output to drain before treating
    // an open, idle pipe as an incomplete exchange.
    let pending: Promise<void>;
    do {
      pending = flushed;
      await pending;
      await delay(shutdownGrace, undefined, { ref: false });
    } while (!finished && pending !== flushed);
    if (!finished)
      fail(new Error("The adapter exited before completing the ACP exchange."));
  };
  child.once("exit", onExit);

  const run = async () => {
    const init = await agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    });
    if (init?.protocolVersion !== PROTOCOL_VERSION)
      throw new Error(
        `Unsupported ACP protocol version: ${init?.protocolVersion}.`,
      );
    const session = await agent.request("session/new", { cwd, mcpServers: [] });
    if (typeof session?.sessionId !== "string" || !session.sessionId)
      throw new Error("The adapter did not return an ACP session ID.");
    sessionId = session.sessionId;
    await configureSession(agent, session, target, options);
    if (interrupted || permissionDenied) return;
    prompting = true;
    try {
      const result = await agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: instruction }],
      });
      return result?.stopReason;
    } finally {
      prompting = false;
      await flushed;
    }
  };

  let stopReason: StopReason | undefined;
  let failure: unknown;
  let exitSignal: NodeJS.Signals | null = null;
  let status: number | null = null;
  try {
    stopReason = await Promise.race([run(), failed]);
  } catch (error) {
    failure = error;
  } finally {
    finished = true;
    child.off("exit", onExit);
    clearTimeout(graceTimer);
    connection.close();
    if (process.platform !== "win32") {
      child.stdin.end();
      await Promise.race([
        exited,
        delay(shutdownGrace, undefined, { ref: false }),
      ]);
    }
    exitSignal = child.signalCode;
    status = child.exitCode;
    try {
      await stopAdapter(child, exited);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      clearTimeout(graceTimer);
      if (interrupted && process.stdout.writableLength)
        process.stdout.destroy();
      process.stdout.off("error", fail);
      for (const signal of signals) process.off(signal, onSignal);
    }
  }

  const signal = interrupted ?? exitSignal;
  if (signal) {
    console.error(`taube: interrupted (${signal})`);
    return 128 + constants.signals[signal];
  }
  if (permissionDenied)
    throw new Error(
      "The adapter requested permission during a non-interactive dispatch.",
    );
  if (failure instanceof RequestError && failure.code === -32000)
    throw new Error(
      `Authentication required. Sign in to ${target.id} before dispatching.`,
    );
  if (status) {
    console.error(`taube: adapter exited with status ${status}`);
    return status;
  }
  if (failure) throw failure;
  if (!stopReason)
    throw new Error("The adapter returned an incomplete prompt response.");
  if (stopReason !== "end_turn") {
    console.error(`taube: target stopped with ${stopReason}`);
    return stopReason === "cancelled" ? 130 : 1;
  }
  return 0;
}
