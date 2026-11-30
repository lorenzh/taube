import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { type PromptResult, readPromptEvents } from "./prompt-events.ts";
import { executableOnPath, type Target } from "./targets.ts";

type DispatchOptions = { cwd?: string; model?: string; effort?: string };

function acpxArguments(
  target: Target,
  cwd: string,
  { model, effort }: DispatchOptions,
) {
  const acpxArgs = [
    "--cwd",
    cwd,
    "--format",
    "json",
    "--non-interactive-permissions",
    "fail",
    "--prompt-retries",
    "0",
  ];
  if (model) acpxArgs.push("--model", model);
  acpxArgs.push(target.profile, "exec", "--file", "-");
  if (effort) {
    if (!target.effortOption)
      throw new Error(
        "Cursor through acpx does not support a separate --effort setting. Use --model with an advertised Cursor model variant.",
      );
    acpxArgs.push("--config-option", `${target.effortOption}=${effort}`);
  }
  return acpxArgs;
}

function exitCode(
  status: number | null,
  signal: NodeJS.Signals | null,
  { malformed, stopReason, lastError }: PromptResult,
) {
  if (signal) {
    console.error(`taube: interrupted (${signal})`);
    return 128 + constants.signals[signal];
  }
  if (status !== 0) {
    console.error(`taube: ${lastError ?? `acpx exited with status ${status}`}`);
    return status ?? 1;
  }
  if (malformed || !stopReason)
    throw new Error("acpx returned an incomplete or invalid event stream");
  if (stopReason !== "end_turn") {
    console.error(`taube: target stopped with ${stopReason}`);
    return stopReason === "cancelled" ? 130 : 1;
  }
  return 0;
}

export async function runAcpx(target: Target, options: DispatchOptions) {
  const cwd = resolve(options.cwd ?? ".");
  const args = acpxArguments(target, cwd, options);
  const instruction = await text(process.stdin);
  if (!instruction.trim())
    throw new Error("Supply a non-empty instruction on stdin.");
  const codexPath =
    target.id === "codex" && process.env.CODEX_PATH === undefined
      ? executableOnPath("codex")
      : null;
  const acpx = createRequire(import.meta.url).resolve("acpx");
  const child = spawn(process.execPath, [acpx, ...args], {
    cwd,
    env: codexPath ? { ...process.env, CODEX_PATH: codexPath } : process.env,
    stdio: ["pipe", "pipe", "inherit"],
  });

  const exited = once(child, "close") as Promise<
    [number | null, NodeJS.Signals | null]
  >;
  // A spawn error can reject this promise before stdout has been consumed.
  exited.catch(() => {});

  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") console.error(`taube: stdin: ${error.message}`);
  });
  // A text block prevents acpx from interpreting a literal JSON instruction as structured input.
  child.stdin.end(JSON.stringify([{ type: "text", text: instruction }]));

  let interrupted: NodeJS.Signals | undefined;
  const forwardSignal = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    child.kill(signal);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, forwardSignal);

  let outputError: Error | undefined;
  const onOutputError = (error: Error) => {
    outputError = error;
    child.kill("SIGTERM");
  };
  process.stdout.on("error", onOutputError);
  const writeText = async (chunk: string) => {
    if (!outputError && !process.stdout.write(chunk)) {
      await once(process.stdout, "drain");
    }
  };
  try {
    const result = await readPromptEvents(child.stdout, writeText);
    const [status, exitSignal] = await exited;
    if (outputError) throw outputError;
    return exitCode(status, interrupted ?? exitSignal, result);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited.catch(() => {});
    }
    process.stdout.off("error", onOutputError);
    for (const signal of signals) process.off(signal, forwardSignal);
  }
}
