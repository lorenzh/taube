#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runAcpx } from "./acpx.ts";
import { surfaces, targets } from "./targets.ts";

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
  switch (process.env.TAUBE_ACP_BACKEND) {
    case undefined:
    case "acpx":
      return runAcpx(target, values);
    case "direct": {
      const { runDirectAcp } = await import("./direct-acp.ts");
      return runDirectAcp(target, values);
    }
    default:
      throw new Error("TAUBE_ACP_BACKEND must be acpx or direct.");
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(
    `taube: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
