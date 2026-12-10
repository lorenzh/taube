import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { type CallerFlags, callerOptions } from "./caller.ts";
import { object } from "./workflow-format.ts";
import { parseWorkflowJson } from "./workflow-json.ts";

import { validateWorkflow, validationResult } from "./workflow-validate.ts";

async function readStubs(stub: unknown, cwd: string) {
  if (typeof stub !== "string") return;
  if (stub === "") return {};
  const data = parseWorkflowJson(await readFile(resolve(cwd, stub), "utf8"));
  if (!object(data)) throw Error("Supply a stub object keyed by step ID.");
  return data;
}
function parseRunArgs(args: string[], run: boolean) {
  // parseArgs has no optional string argument. Keep the workflow positional
  // when --stub appears alone or immediately before its only file.
  const normalized = args.map((arg, i) => {
    if (!run || arg !== "--stub") return arg;
    const next = args[i + 1];
    if (!next || next.startsWith("-")) return "--stub=";
    return arg;
  });
  const parse = (argv: string[]) =>
    parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        cwd: { type: "string" },
        input: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
        worktree: { type: "boolean" },
        "accept-edits": { type: "boolean" },
        "permission-mode": { type: "string" },
        ...(run && {
          ...callerOptions,
          stub: { type: "string" as const },
        }),
      },
    });
  const result = parse(normalized);
  if (run && !result.positionals.length && normalized.includes("--stub"))
    return parse(normalized.map((arg) => (arg === "--stub" ? "--stub=" : arg)));
  return result;
}
export async function workflowCommand(
  command = "",
  args: string[],
  help: string,
) {
  if (command === "continue") return continueCommand(args, help);
  if (command === "watch") return readCommand(command, args, help);
  const run = command === "run";
  let result = validationResult();
  try {
    if (["status", "stop", "journal"].includes(command)) {
      return await readCommand(command, args, help);
    }
    if (!run && command !== "validate")
      throw Error("Use workflow run or workflow validate.");
    const { values, positionals } = parseRunArgs(args, run);
    if (values.help) {
      console.log(help);
      return 0;
    }
    checkPermissionMode(values["permission-mode"], run);
    const { cwd, file, program } = await loadProgram(values, positionals, run);
    result = program.result;
    if (run && result.ok) {
      const stub = await readStubs(values.stub, cwd);
      const { storedWorkflow } = await import("./workflow-store.ts");
      const { result: outcome, publicationFailed } = await storedWorkflow(
        program,
        {
          cwd,
          file,
          worktree: !!values.worktree,
          edits: !!values["accept-edits"],
          stub,
        },
        values as CallerFlags,
      );
      console.log(JSON.stringify(outcome));
      return publicationFailed ? 1 : runExit(outcome.status);
    }
  } catch (e) {
    result.ok = false;
    result.problems.push({
      path: "",
      rule: "usage",
      message: e instanceof Error ? e.message : String(e),
    });
  }
  console.log(
    JSON.stringify(
      run
        ? {
            runId: null,
            status: "invalid",
            output: null,
            error: null,
            journal: null,
            steps: [],
            totals: { dispatches: 0, retries: 0, schemaRetries: 0, ms: 0 },
            problems: result.problems,
          }
        : result,
    ),
  );
  return result.ok ? 0 : 2;
}

function runExit(status: string) {
  if (status === "interrupted") return 130;
  return status === "completed" ? 0 : 1;
}

function checkPermissionMode(mode: unknown, run: boolean) {
  if (!run && mode === "caller") return;
  if (mode !== undefined && mode !== "deny")
    throw Error(
      "Workflow run requires deny permissions. Use --accept-edits to permit edit mode.",
    );
}

async function loadProgram(
  values: ReturnType<typeof parseRunArgs>["values"],
  positionals: string[],
  run: boolean,
) {
  if (positionals.length !== 1)
    throw Error("Supply one workflow file or - for stdin.");
  const cwd = resolve(values.cwd ?? ".");
  const source =
    positionals[0] === "-"
      ? await text(process.stdin)
      : await readFile(resolve(cwd, positionals[0]), "utf8");
  return {
    cwd,
    file: positionals[0] === "-" ? undefined : resolve(cwd, positionals[0]),
    program: await validateWorkflow(source, cwd, values.input, run, {
      worktree: !!values.worktree,
      writes:
        !!values["accept-edits"] || values["permission-mode"] === "caller",
    }),
  };
}

async function readCommand(command: string, args: string[], help: string) {
  if (args.includes("--help")) {
    console.log(help);
    return 0;
  }
  if (command === "watch") {
    const { workflowWatch } = await import("./workflow-watch.ts");
    await workflowWatch(args);
    return 0;
  }
  const { workflowRead } = await import("./workflow-commands.ts");
  console.log(JSON.stringify(await workflowRead(command, args)));
  return 0;
}

async function continueCommand(args: string[], help: string) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(help);
    return 0;
  }
  try {
    if (args.length !== 1) throw Error("Supply one workflow run ID.");
    const { continueWorkflow } = await import("./workflow-store.ts");
    const outcome = await continueWorkflow(args[0]);
    console.log(JSON.stringify(outcome));
    return runExit(outcome.status);
  } catch (error) {
    const { PublicationFailure } = await import("./workflow-result.ts");
    if (error instanceof PublicationFailure)
      console.log(JSON.stringify(error.result));
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
