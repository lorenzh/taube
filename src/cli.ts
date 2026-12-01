#!/usr/bin/env node
import { parseArgs } from "node:util";
import manifest from "../package.json" with { type: "json" };
import { listSessions } from "./sessions.ts";
import { surfaces, targets } from "./targets.ts";

const targetIds = targets.map(({ id }) => id);
const help = `Usage:
  taube --version
  taube surfaces
  taube auth check <${targetIds.join("|")}>
  taube sessions [list] [--dispatcher ID | --mine | --all] [--status STATUS]
  taube dispatch <${targetIds.join("|")}> [--model ID] [--effort LEVEL] [--cwd DIR] [--dispatcher ID]

surfaces lists the target launchers and their last known authentication status.
auth check queries one target CLI and records its login status.
sessions prints JSON listing dispatches started by the current dispatcher.
dispatch reads one instruction from stdin and starts a fresh ACP session.
Assistant text streams to stdout. Diagnostics go to stderr. Partial turns and
permission requests exit nonzero.

  --cwd DIR       Run the adapter in DIR (default: current directory).
  --model ID      Select a model advertised by the adapter.
  --effort LEVEL  Select an advertised reasoning effort for Codex, Claude or Grok.
  --dispatcher ID  Identify the caller of a dispatch, or filter sessions by caller.
  --mine           List sessions started by the current dispatcher (default).
  --all            List sessions from all dispatchers.
  --status STATUS  Filter by running, finished, completed, failed or interrupted.
  -V, --version    Print the installed Taube version.
  -h, --help       Show this help.

Omit --model and --effort to use the target defaults. For Cursor, use --model
to select a model variant with the desired effort.`;

function currentDispatcher(explicit?: string): string | null {
  if (explicit !== undefined) {
    if (!explicit.trim())
      throw new Error("--dispatcher needs a non-empty value");
    return explicit;
  }
  if (process.env.TAUBE_DISPATCHER?.trim()) return process.env.TAUBE_DISPATCHER;
  const codex = process.env.CODEX_THREAD_ID?.trim();
  const claude = process.env.CLAUDE_CODE_SESSION_ID?.trim();
  if (codex && !claude) return `codex:${codex}`;
  if (claude && !codex) return `claude:${claude}`;
  return null;
}

async function showSessions(args: string[]) {
  const { values } = parseArgs({
    args: args[0] === "list" ? args.slice(1) : args,
    options: {
      dispatcher: { type: "string" },
      mine: { type: "boolean" },
      all: { type: "boolean" },
      status: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (
    [values.mine, values.all, values.dispatcher !== undefined].filter(Boolean)
      .length > 1
  )
    throw new Error("Choose one of --mine, --dispatcher ID or --all.");
  const dispatcher = values.all ? null : currentDispatcher(values.dispatcher);
  if (!values.all && dispatcher === null)
    throw new Error(
      "Could not identify the current dispatcher. Use --dispatcher ID to select a dispatcher or --all to list every session.",
    );
  const statuses = [
    "running",
    "finished",
    "completed",
    "failed",
    "interrupted",
  ];
  const status = values.status;
  if (status !== undefined && !statuses.includes(status))
    throw new Error(`Choose a --status: ${statuses.join(", ")}.`);
  const sessions = (await listSessions()).filter(
    (session) =>
      (dispatcher === null || session.dispatcher === dispatcher) &&
      (!status ||
        (status === "finished"
          ? session.status !== "running"
          : session.status === status)),
  );
  console.log(JSON.stringify({ sessions }, null, 2));
  return 0;
}

async function main([command, targetId, ...args]: string[]) {
  if (command === "--version" || command === "-V") {
    if (targetId !== undefined) throw new Error("Usage: taube --version");
    console.log(manifest.version);
    return 0;
  }
  if (
    !command ||
    command === "--help" ||
    command === "-h" ||
    targetId === "--help" ||
    targetId === "-h"
  ) {
    console.log(help);
    return 0;
  }
  if (command === "surfaces" && !targetId) {
    console.log(JSON.stringify(await surfaces(), null, 2));
    return 0;
  }
  if (command === "auth") {
    const target = targets.find(({ id }) => id === args[0]);
    if (targetId !== "check" || args.length !== 1 || !target)
      throw new Error(`Usage: taube auth check <${targetIds.join("|")}>.`);
    const { checkAuth } = await import("./auth-check.ts");
    const result = await checkAuth(target.id);
    console.log(JSON.stringify(result, null, 2));
    return result.authenticated ? 0 : 1;
  }
  if (command === "sessions")
    return showSessions(targetId === undefined ? [] : [targetId, ...args]);
  if (command !== "dispatch")
    throw new Error(
      "Expected surfaces, auth, sessions or dispatch. See taube --help.",
    );
  const target = targets.find(({ id }) => id === targetId);
  if (!target) throw new Error(`Choose one target: ${targetIds.join(", ")}.`);
  const { values } = parseArgs({
    args,
    options: {
      cwd: { type: "string" },
      dispatcher: { type: "string" },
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
  const { runDirectAcp } = await import("./direct-acp.ts");
  return runDirectAcp(target, {
    ...values,
    dispatcher: currentDispatcher(values.dispatcher),
  });
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(
    `taube: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
