// Named definitions share a directory with run journals. Only direct entries
// participate in ownership, and an earlier entry reserves its name before I/O.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { text } from "node:stream/consumers";
import { findDispatcherProject } from "../session-cli.ts";
import { errorMessage } from "../shared/errors.ts";
import { isWorkflowRunId, runsDirectory } from "../workflow-journal.ts";
import {
  inspectWorkflow,
  type ValidationOptions,
  validateWorkflow,
} from "../workflow-validate.ts";

const workflowName = /^(?:[A-Za-z_][A-Za-z0-9_]*|[a-z]+(?:-[a-z]+)+)$/;
const hint = "For an explicit path use taube workflow run './flows/mine.json'.";
type Root = { scope: "project" | "home"; dir: string };
type Candidate = { root: Root; file: string };
type Location = { scope: Root["scope"] | "path" | "stdin"; source: string };
type Origin = Location & { shadowed: Location[]; basename?: string };

export class DiscoveryError extends Error {}

async function entries(root: Root, requested?: string) {
  try {
    const dir = await realpath(root.dir);
    const files = (await readdir(dir)).filter((entry) =>
      requested ? entry === `${requested}.json` : entry.endsWith(".json"),
    );
    return { ...root, dir, files: files.sort() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new DiscoveryError(errorMessage(error), { cause: error });
  }
}

async function discover(requested?: string) {
  const project = await findDispatcherProject(process.cwd());
  const candidates = new Map<string, Candidate[]>();
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const spec of [
    { scope: "project", dir: join(project, ".taube", "workflows") },
    { scope: "home", dir: runsDirectory() },
  ] as const) {
    const root = await entries(spec, requested).catch((error) => {
      // An inaccessible shadow root cannot change a known project winner.
      if (!requested || !candidates.has(requested)) throw error;
    });
    if (!root || seen.has(root.dir)) continue;
    seen.add(root.dir);
    for (const entry of root.files) {
      const name = entry.slice(0, -5);
      const file = join(root.dir, entry);
      if (!workflowName.test(name)) {
        hints.push(
          `Use an explicit path: taube workflow run '${file.replaceAll("'", "'\\''")}'`,
        );
        continue;
      }
      const list = candidates.get(name) ?? [];
      list.push({ root, file });
      candidates.set(name, list);
    }
  }
  return { candidates, hints };
}

async function locate({ root, file }: Candidate): Promise<Location> {
  const source = await realpath(file);
  const path = relative(root.dir, source);
  if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`))
    throw Error(`${file} escapes ${root.dir}.`);
  if (isWorkflowRunId(path.split(sep)[0]))
    throw Error(`${file} points into a workflow journal.`);
  if (!(await stat(source)).isFile())
    throw Error(`${file} is not a regular file.`);
  return { scope: root.scope, source };
}

async function named(
  name: string,
  [winner, later]: Candidate[],
): Promise<Origin> {
  if (!winner) throw Error(`No workflow named "${name}". ${hint}`);
  const location = await locate(winner);
  // A shadow need only be a contained regular file. Its contents are irrelevant.
  const shadow = later && (await locate(later).catch(() => undefined));
  return { ...location, basename: name, shadowed: shadow ? [shadow] : [] };
}

async function origin(arg: string, cwd: string): Promise<Origin> {
  if (arg === "-") return { scope: "stdin", source: "<stdin>", shadowed: [] };
  if (arg.includes("/") || arg.includes(sep) || arg.endsWith(".json"))
    return {
      scope: "path",
      source: await realpath(resolve(cwd, arg)),
      basename: basename(arg, ".json"),
      shadowed: [],
    };
  if (!workflowName.test(arg))
    throw Error(
      `Use kebab-case or a legacy identifier for the workflow name. ${hint}`,
    );
  const { candidates } = await discover(arg);
  return named(arg, candidates.get(arg) ?? []);
}

async function load<T extends ReturnType<typeof inspectWorkflow>>(
  location: Origin,
  read: (content: string) => T | Promise<T>,
) {
  const { source, scope, shadowed, basename } = location;
  const content =
    scope === "stdin"
      ? await text(process.stdin)
      : await readFile(source, "utf8");
  const program = await read(content);
  const { raw, result } = program;
  const name =
    basename ?? (typeof raw.name === "string" ? raw.name : "<stdin>");
  if (typeof raw.name === "string" && raw.name !== name) {
    result.problems.unshift({
      path: "name",
      rule: "name-mismatch",
      message: `workflow name mismatch: ${source} declares ${JSON.stringify(raw.name)} but its file name is ${JSON.stringify(name)}`,
    });
    result.ok = false;
  }
  if (scope !== "stdin")
    for (const problem of result.problems)
      if (problem.rule !== "name-mismatch")
        problem.message = `${source}: ${problem.message}`;
  return {
    program,
    detail: {
      name,
      description: typeof raw.description === "string" ? raw.description : "",
      scope,
      source,
      shadowed,
      ...program.detail,
    },
  };
}

export async function loadDefinition(
  arg: string,
  cwd: string,
  options: { inputs?: string[]; run: boolean; policy: ValidationOptions },
) {
  const location = await origin(arg, cwd);
  const { program } = await load(location, (content) =>
    validateWorkflow(content, cwd, options.inputs, options.run, options.policy),
  );
  return {
    cwd,
    name:
      location.scope === "project" || location.scope === "home"
        ? arg
        : undefined,
    file: location.scope === "stdin" ? undefined : location.source,
    program,
  };
}

async function inspect(location: Origin) {
  const { program, detail } = await load(location, inspectWorkflow);
  const problem = program.result.problems[0];
  if (problem)
    throw Error(`${problem.path} (${problem.rule}): ${problem.message}`);
  return detail;
}

export async function showDefinition(arg: string, cwd: string) {
  return inspect(await origin(arg, cwd));
}

export async function listDefinitions() {
  const { candidates, hints } = await discover();
  const workflows = [];
  const invalid = [];
  for (const [name, files] of candidates) {
    let source = files[0].file;
    try {
      const location = await named(name, files);
      source = location.source;
      const { description } = await inspect(location);
      workflows.push({ name, description });
    } catch (error) {
      invalid.push({
        name,
        scope: files[0].root.scope,
        source,
        error: errorMessage(error),
      });
    }
  }
  workflows.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { workflows, invalid, hints };
}
