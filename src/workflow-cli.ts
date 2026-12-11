import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { type CallerFlags, callerOptions } from "./caller.ts";
import { errorMessage } from "./shared/errors.ts";
import { exitCodes } from "./shared/exit-codes.ts";
import { isRecord } from "./shared/record.ts";
import { WorkflowEvaluator } from "./workflow-evaluator.ts";
import { fields } from "./workflow-format.ts";
import { parseWorkflowJson } from "./workflow-json.ts";
import { WorkflowStubs } from "./workflow-stubs.ts";
import {
  validateTransform,
  validateWorkflow,
  validationResult,
} from "./workflow-validate.ts";
import { asJson, type Json, serialized, valueBytes } from "./workflow-value.ts";

async function readStubs(
  stub: unknown,
  cwd: string,
  program: Awaited<ReturnType<typeof validateWorkflow>>,
) {
  if (typeof stub !== "string") return;
  let data: unknown = {};
  if (stub !== "") {
    const source = await readFile(resolve(cwd, stub), "utf8");
    try {
      data = parseWorkflowJson(source);
    } catch (error) {
      throw Error(`Stub ${stub}: ${errorMessage(error)}`, { cause: error });
    }
  }
  if (!isRecord(data)) throw Error("Supply a stub object keyed by step ID.");
  return new WorkflowStubs(
    data,
    fields(program.raw.steps),
    program.result.limits,
  );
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
          detach: { type: "boolean" as const },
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
  detachedWorker = false,
) {
  if (command === "continue") return continueCommand(args, help);
  if (command === "watch") return readCommand(command, args, help);
  const run = command === "run";
  let result = validationResult();
  try {
    if (command === "eval") return await evalCommand(args, help);
    if (
      ["status", "stop", "journal", "permissions", "wait"].includes(command)
    ) {
      return await readCommand(command, args, help);
    }
    if (!run && command !== "validate")
      throw Error("Use workflow run or workflow validate.");
    const { values, positionals } = parseRunArgs(args, run);
    if (values.help) {
      console.log(help);
      return 0;
    }
    checkPermissionMode(values["permission-mode"], run && !values.detach);
    if (run && values.detach && !detachedWorker) {
      const { detachWorkflow } = await import("./workflow-detach.ts");
      return await detachWorkflow(args, positionals[0] === "-");
    }
    const loaded = await loadProgram(values, positionals, run);
    result = loaded.program.result;
    if (run && result.ok)
      return await executeRun(loaded, values, detachedWorker);
  } catch (e) {
    result.ok = false;
    result.problems.push({
      path: "",
      rule: "usage",
      message: e instanceof Error ? e.message : String(e),
    });
  }
  return printValidationResult(result, run);
}

async function executeRun(
  { cwd, name, file, program }: Awaited<ReturnType<typeof loadProgram>>,
  values: ReturnType<typeof parseRunArgs>["values"],
  detachedWorker = false,
) {
  const stub = await readStubs(values.stub, cwd, program);
  const { storedWorkflow } = await import("./workflow-store.ts");
  let acknowledged = false;
  const { result: outcome, publicationFailed } = await storedWorkflow(
    program,
    {
      cwd,
      name,
      file,
      worktree: !!values.worktree,
      edits: !!values["accept-edits"],
      stub,
      callerPermissions: values["permission-mode"] === "caller",
      registered: detachedWorker
        ? (receipt) => {
            process.send?.(receipt);
            acknowledged = true;
          }
        : undefined,
    },
    values as CallerFlags,
  );
  if (!acknowledged) console.log(JSON.stringify(outcome));
  return publicationFailed ? 1 : runExit(outcome.status);
}

function printValidationResult(
  result: ReturnType<typeof validationResult>,
  run: boolean,
) {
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
  return result.ok ? exitCodes.success : exitCodes.invalidWorkflow;
}

function runExit(status: string) {
  if (status === "interrupted") return exitCodes.stopRequested;
  return status === "completed" ? exitCodes.success : exitCodes.failure;
}

function checkPermissionMode(mode: unknown, run: boolean) {
  if (!run && mode === "caller") return;
  if (mode !== undefined && mode !== "deny")
    throw Error(
      "Use --permission-mode deny or start caller mode with --detach. Use --accept-edits to permit edit mode.",
    );
}

async function workflowSource(
  arg: string,
  cwd: string,
): Promise<{ name?: string; file?: string }> {
  if (arg === "-") return {};
  if (arg.includes("/") || arg.endsWith(".json"))
    return { file: resolve(cwd, arg) };
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(arg))
    throw Error(
      "Use an identifier for the workflow name, or supply a file path.",
    );
  const { findDispatcherProject } = await import("./session-cli.ts");
  const project = await realpath(await findDispatcherProject(process.cwd()));
  const dir = resolve(project, ".taube/workflows");
  const file = await realpath(resolve(dir, `${arg}.json`));
  if (!file.startsWith(dir + sep))
    throw Error(
      "Named workflows must reside in the project's .taube/workflows directory.",
    );
  return { name: arg, file };
}

async function evalCommand(args: string[], help: string) {
  // A leading minus is part of an expression such as -$cost.
  const first = args[0];
  const unary =
    first?.startsWith("-") && !first.startsWith("--") && first !== "-h";
  const { values, positionals } = parseArgs({
    args: unary ? [...args.slice(1), "--", first] : args,
    allowPositionals: true,
    options: {
      values: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  if (positionals.length !== 1) throw Error("Supply one expression.");
  const data =
    values.values === undefined
      ? {}
      : parseWorkflowJson(await readFile(values.values, "utf8"));
  if (!isRecord(data))
    throw Error("Supply a JSON object of variable bindings.");
  const bindings: Record<string, Json> = Object.create(null);
  bindings.inputs = {};
  for (const [name, value] of Object.entries(data)) {
    bindings[name] = asJson(value);
    serialized(bindings[name], valueBytes);
  }
  const [source] = positionals;
  const expressions = validateTransform(source, bindings);
  const worker = new WorkflowEvaluator(
    expressions,
    {},
    new AbortController().signal,
  );
  try {
    console.log(
      JSON.stringify(await worker.evaluate(source, "transform", bindings)),
    );
  } finally {
    await worker.close();
  }
  return 0;
}

async function loadProgram(
  values: ReturnType<typeof parseRunArgs>["values"],
  positionals: string[],
  run: boolean,
) {
  if (positionals.length !== 1)
    throw Error("Supply one workflow name, file or - for stdin.");
  const cwd = resolve(values.cwd ?? ".");
  if (values.cwd !== undefined && !(await stat(cwd)).isDirectory())
    throw Error(`Expected a directory for --cwd: ${cwd}`);
  const { name, file } = await workflowSource(positionals[0], cwd);
  const source = file
    ? await readFile(file, "utf8")
    : await text(process.stdin);
  return {
    cwd,
    name,
    file,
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
  if (command === "wait") {
    if (args.length !== 1) throw Error("Supply one workflow run ID.");
    const { recoverResult } = await import("./workflow-result.ts");
    const result = await recoverResult(args[0], Infinity);
    if (!result) throw Error("Workflow has no terminal result.");
    console.log(JSON.stringify(result));
    return runExit(result.status);
  }
  if (command === "permissions") {
    const { workflowPermissions } = await import("./workflow-permissions.ts");
    console.log(JSON.stringify(await workflowPermissions(args)));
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
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: callerOptions,
    });
    if (positionals.length !== 1) throw Error("Supply one workflow run ID.");
    const { continueWorkflow } = await import("./workflow-store.ts");
    const outcome = await continueWorkflow(positionals[0], values);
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
