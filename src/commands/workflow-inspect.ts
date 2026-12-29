// Parse and render definition inspection independently of run status and journals.
import { resolve } from "node:path";
import { errorMessage } from "../shared/errors.ts";
import { exitCodes } from "../shared/exit-codes.ts";
import {
  DiscoveryError,
  listDefinitions,
  showDefinition,
} from "../workflow/definitions.ts";
import { parseCommandArgs, RepeatedOptionError } from "./parse-args.ts";

type Detail = Awaited<ReturnType<typeof showDefinition>>;
function field(value: Detail["steps"][number]["agent"]) {
  if (value.kind === "omitted") return "omitted";
  if (value.kind === "fixed") return `fixed ${JSON.stringify(value.value)}`;
  return `${value.kind} ${value.setting}`;
}
function showText(detail: Detail) {
  const lines = [
    `${detail.name}  ${detail.description}`,
    `Source (${detail.scope})  ${detail.source}`,
  ];
  for (const other of detail.shadowed)
    lines.push(`Shadowed (${other.scope})  ${other.source}`);
  lines.push("Settings");
  for (const d of detail.settings) {
    const value = d.required
      ? "required"
      : `default ${JSON.stringify(d.default)}`;
    lines.push(
      `  ${d.name} (${d.type}, ${value})  ${d.description}`,
      `    Used by  ${d.consumedBy.join(", ") || "none"}`,
    );
  }
  lines.push("Steps");
  for (const s of detail.steps)
    lines.push(
      `  ${s.id}  agent ${field(s.agent)}  model ${field(s.model)}  effort ${field(s.effort)}`,
    );
  return lines.join("\n");
}

async function list(json: boolean) {
  const { workflows, invalid, hints } = await listDefinitions();
  for (const hint of hints) console.error(hint);
  for (const entry of invalid) console.error(entry.error);
  if (json) console.log(JSON.stringify({ workflows, invalid }));
  else {
    console.log("NAME  DESCRIPTION");
    for (const { name, description } of workflows)
      console.log(`${name}  ${description.trim().replace(/\s+/g, " ")}`);
  }
  return invalid.length ? exitCodes.invalidWorkflow : exitCodes.success;
}

export async function inspectCommand(
  command: "list" | "show",
  args: string[],
  help: string,
) {
  try {
    const { values, positionals } = parseCommandArgs({
      args,
      allowPositionals: true,
      options: {
        output: { type: "string", multiple: true },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        cwd: { type: "string" },
      },
    });
    if (values.help) {
      console.log(help);
      return 0;
    }
    const outputs = new Set(values.output);
    if (values.json) outputs.add("json");
    if (
      outputs.size > 1 ||
      [...outputs].some((o) => o !== "text" && o !== "json")
    )
      throw Error(
        "Choose one output format with --output text, --output json or --json.",
      );
    const json = outputs.has("json");
    if (command === "list") {
      if (positionals.length || values.cwd !== undefined)
        throw Error("workflow list takes no workflow or --cwd.");
      return await list(json);
    }
    if (positionals.length !== 1)
      throw Error(
        "Supply one workflow name, file or - for stdin. Example: taube workflow show './flows/mine.json'.",
      );
    const detail = await showDefinition(
      positionals[0],
      resolve(values.cwd ?? "."),
    );
    console.log(json ? JSON.stringify(detail) : showText(detail));
    return exitCodes.success;
  } catch (error) {
    console.error(errorMessage(error));
    return error instanceof DiscoveryError ||
      error instanceof RepeatedOptionError
      ? exitCodes.failure
      : exitCodes.invalidWorkflow;
  }
}
