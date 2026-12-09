import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { validateWorkflow, validationResult } from "./workflow-validate.ts";
export async function workflowCommand(
  command: string | undefined,
  args: string[],
  help: string,
) {
  let result = validationResult();
  try {
    if (command !== "validate")
      throw Error("Use workflow validate FILE or workflow validate -.");
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        cwd: { type: "string" },
        input: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(help);
      return 0;
    }
    if (positionals.length !== 1)
      throw Error("Supply one workflow file or - for stdin.");
    const cwd = resolve(values.cwd ?? ".");
    const source =
      positionals[0] === "-"
        ? await text(process.stdin)
        : await readFile(resolve(cwd, positionals[0]), "utf8");
    result = (await validateWorkflow(source, cwd, values.input)).result;
  } catch (e) {
    result.problems.push({
      path: "",
      rule: "usage",
      message: `Use workflow validate FILE or -. ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  console.log(JSON.stringify(result));
  return result.ok ? 0 : 2;
}
