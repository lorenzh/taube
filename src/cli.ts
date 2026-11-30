#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { delimiter, resolve } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";

const targets = [
  {
    id: "codex",
    profile: "codex",
    launcher: "codex-acp",
    effortOption: "reasoning_effort",
  },
  {
    id: "claude",
    profile: "claude",
    launcher: "claude-agent-acp",
    effortOption: "effort",
  },
  {
    id: "grok",
    profile: "grok-build",
    launcher: "grok",
    effortOption: "reasoning_effort",
  },
  {
    id: "cursor",
    profile: "cursor",
    launcher: "cursor-agent",
    effortOption: null,
  },
] as const;

const targetIds = targets.map(({ id }) => id);
const help = `Usage:
  taube surfaces
  taube dispatch <${targetIds.join("|")}> [--model ID] [--effort LEVEL] [--cwd DIR]

surfaces lists supported targets and checks each built-in ACP launcher on PATH.
dispatch reads one instruction from stdin, starts a fresh session, and streams
assistant text to stdout. Diagnostics go to stderr. A partial turn exits nonzero.
Omit model and effort to use the target defaults.
For Cursor, select an advertised model variant with --model. Cursor through
acpx does not expose a separate --effort setting.`;

function executableOnPath(command: string) {
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
      : [""];
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    for (const extension of extensions) {
      const candidate = resolve(directory, command + extension);
      try {
        accessSync(candidate, fsConstants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
}
function surfaces() {
  return {
    targets: targets.map(({ id, profile, effortOption, launcher }) => ({
      id,
      profile,
      effortOption,
      launcher: {
        command: launcher,
        onPath: Boolean(executableOnPath(launcher)),
      },
      account: "unverified",
    })),
  };
}

type AcpEvent = {
  id?: string | number;
  method?: string;
  params?: {
    update?: {
      sessionUpdate?: string;
      content?: { type?: string; text?: string };
    };
  };
  result?: { stopReason?: string };
  error?: { message?: string };
};

async function runAcpx(args: string[], cwd: string, codex: boolean) {
  const instruction = await text(process.stdin);
  if (!instruction.trim())
    throw new Error("Supply a non-empty instruction on stdin.");
  const codexPath =
    codex && process.env.CODEX_PATH === undefined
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
  exited.catch(() => {});
  // acpx also accepts structured input. A text block preserves literal JSON and whitespace.
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") console.error(`taube: stdin: ${error.message}`);
  });
  child.stdin.end(JSON.stringify([{ type: "text", text: instruction }]));
  let interrupted: NodeJS.Signals | undefined;
  const forwardSignal = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    child.kill(signal);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const handlers = signals.map((signal) => () => forwardSignal(signal));
  for (const [index, signal] of signals.entries())
    process.on(signal, handlers[index]);

  let promptId: string | number | undefined;
  let stopReason: string | undefined;
  let malformed = false;
  let lastError: string | undefined;
  let outputError: Error | undefined;
  const onOutputError = (error: Error) => {
    outputError = error;
    child.kill("SIGTERM");
  };
  process.stdout.on("error", onOutputError);
  try {
    const lines = createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      let event: AcpEvent;
      try {
        event = JSON.parse(line);
        if (!event || typeof event !== "object") throw new Error();
      } catch {
        malformed = true;
        continue;
      }
      if (event.method === "session/prompt") promptId = event.id;
      const update = event.params?.update;
      if (
        !outputError &&
        event.method === "session/update" &&
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      ) {
        if (!process.stdout.write(update.content.text))
          await once(process.stdout, "drain");
      }
      if (
        promptId !== undefined &&
        event.id === promptId &&
        typeof event.result?.stopReason === "string"
      )
        stopReason = event.result.stopReason;
      if (typeof event.error?.message === "string")
        lastError = event.error.message;
    }
    const [status, exitSignal] = await exited;
    if (outputError) throw outputError;
    const signal = interrupted ?? exitSignal;
    if (signal) {
      console.error(`taube: interrupted (${signal})`);
      return 128 + constants.signals[signal];
    }
    if (status !== 0) {
      console.error(
        `taube: ${lastError ?? `acpx exited with status ${status}`}`,
      );
      return status ?? 1;
    }
    if (malformed || !stopReason)
      throw new Error("acpx returned an incomplete or invalid event stream");
    if (stopReason !== "end_turn") {
      console.error(`taube: target stopped with ${stopReason}`);
      return stopReason === "cancelled" ? 130 : 1;
    }
    return 0;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited.catch(() => {});
    }
    process.stdout.off("error", onOutputError);
    for (const [index, signal] of signals.entries())
      process.off(signal, handlers[index]);
  }
}

async function main([command, targetId, ...args]: string[]) {
  if (
    !command ||
    command === "--help" ||
    command === "-h" ||
    (command === "dispatch" && (targetId === "--help" || targetId === "-h"))
  ) {
    console.log(help);
    return 0;
  }
  if (command === "surfaces" && !targetId) {
    console.log(JSON.stringify(surfaces(), null, 2));
    return 0;
  }
  if (command !== "dispatch")
    throw new Error("Expected surfaces or dispatch. See taube --help.");
  const target = targets.find(({ id }) => id === targetId);
  if (!target) throw new Error(`Choose one target: ${targetIds.join(", ")}.`);
  const { values } = parseArgs({
    args,
    options: {
      cwd: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string" && !value.trim())
      throw new Error(`--${name} needs a non-empty value`);
  }
  const cwd = resolve(values.cwd ?? ".");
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
  if (values.model) acpxArgs.push("--model", values.model);
  acpxArgs.push(target.profile, "exec", "--file", "-");
  if (values.effort) {
    if (!target.effortOption)
      throw new Error(
        "Cursor through acpx does not support a separate --effort setting. Use --model with an advertised Cursor model variant.",
      );
    acpxArgs.push("--config-option", `${target.effortOption}=${values.effort}`);
  }
  return runAcpx(acpxArgs, cwd, target.id === "codex");
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(
    `taube: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
