#!/usr/bin/env node
import { parseArgs } from "node:util";
import { surfaces, targets } from "./targets.ts";

const targetIds = targets.map(({ id }) => id);
const help = `Usage:
  taube surfaces
  taube dispatch <${targetIds.join("|")}> [--model ID] [--effort LEVEL] [--cwd DIR]

surfaces prints JSON listing the targets and whether each launcher is on PATH.
dispatch reads one instruction from stdin and starts a fresh ACP session.
Assistant text streams to stdout. Diagnostics go to stderr. Partial turns and
permission requests exit nonzero.

  --cwd DIR       Run the adapter in DIR (default: current directory).
  --model ID      Select a model advertised by the adapter.
  --effort LEVEL  Select an advertised reasoning effort for Codex, Claude or Grok.
  -h, --help      Show this help.

Omit --model and --effort to use the target defaults. For Cursor, use --model
to select a model variant with the desired effort.`;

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
  const { runDirectAcp } = await import("./direct-acp.ts");
  return runDirectAcp(target, values);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(
    `taube: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
