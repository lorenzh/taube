import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { noCaller } from "../fixtures/caller-env.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
let base: string, cwd: string, home: string, project: string, personal: string;
const graph = { version: 1, steps: { answer: { transform: "42" } } };
const legacy = JSON.stringify(graph);

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "workflow-definitions-"));
  cwd = join(base, "repo");
  home = join(base, "custom");
  project = join(cwd, ".taube", "workflows");
  personal = join(home, "workflows");
  await mkdir(cwd);
});
afterEach(() => rm(base, { recursive: true, force: true }));

function cli(args: string[], stdin = "") {
  const child = Bun.spawnSync(
    ["node", resolve(import.meta.dir, "../../src/cli.ts"), "workflow", ...args],
    {
      cwd,
      env: {
        ...process.env,
        ...noCaller,
        HOME: base,
        LOSOFT_TAUBE_HOME: home,
        CODEX_THREAD_ID: "test",
        TAUBE_OFFLINE: "1",
      },
      stdin: Buffer.from(stdin),
    },
  );
  const out = child.stdout.toString();
  return {
    code: child.exitCode,
    out,
    err: child.stderr.toString(),
    json: () => JSON.parse(out),
  };
}

test("missing and empty scopes stay empty, and output modes are explicit", async () => {
  expect(cli(["list"]).out).toBe("NAME  DESCRIPTION\n");
  expect(await readdir(base)).toEqual(["repo"]);
  expect(await readdir(cwd)).toEqual([]);
  await mkdir(personal, { recursive: true });
  await mkdir(project, { recursive: true });
  expect(cli(["list", "--output", "json"]).json()).toEqual({
    workflows: [],
    invalid: [],
  });
  for (const args of [
    ["list", "--output", "yaml"],
    ["list", "--json", "--output", "text"],
    ["show", "-", "--output", "text", "--output", "json"],
  ])
    expect(cli(args, legacy).code).toBe(2);
  const missing = cli(["show", "missing-workflow"]);
  expect(missing.err).toContain('No workflow named "missing-workflow"');
  expect(missing.err).toContain("'./flows/mine.json'");
  for (const name of ["bad--name", "bad-name_", "bad-name.."])
    expect(cli(["show", name]).err).toContain("Use kebab-case");
  const help = cli(["--help"]).out;
  for (const example of [
    "workflow show",
    "workflow list",
    "$personal/return-answer.json",
    ".taube/workflows/double-number.json",
    "workflow validate double-number",
    "workflow run double-number",
    "--set KEY=VALUE",
  ])
    expect(help).toContain(example);
});

test("discovers kebab-case and legacy names with project precedence alongside journals", async () => {
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
  cwd = join(cwd, "nested");
  await mkdir(cwd);
  await mkdir(project, { recursive: true });
  await mkdir(personal, { recursive: true });
  const source = join(project, "decision-mediation.json");
  const description = "  a\tb\nc  ";
  await writeFile(
    source,
    JSON.stringify({ ...graph, description, name: "decision-mediation" }),
  );
  await writeFile(join(personal, "decision-mediation.json"), "{");
  await writeFile(join(personal, "decision_mediation.json"), legacy);
  await writeFile(join(personal, "running-issue-pipelines.json"), legacy);
  await writeFile(join(project, "Audit.json"), legacy);
  await writeFile(join(personal, "audit.json"), legacy);
  await writeFile(join(project, "_build.json"), legacy);
  await writeFile(join(personal, "not--valid.json"), "{");
  const text = cli(["list", "--output", "text"]);
  expect(text.code).toBe(0);
  expect(text.out).toContain("decision-mediation  a b c\n");
  expect(text.err).toContain(`'${personal}/not--valid.json'`);
  const json = cli(["list", "--json"]);
  expect(json.err).toBe(text.err);
  expect(json.json()).toEqual({
    workflows: [
      { name: "Audit", description: "" },
      { name: "_build", description: "" },
      { name: "audit", description: "" },
      { name: "decision-mediation", description },
      { name: "decision_mediation", description: "" },
      { name: "running-issue-pipelines", description: "" },
    ],
    invalid: [],
  });
  const show = cli([
    "show",
    "decision-mediation",
    "--cwd",
    home,
    "--output",
    "json",
  ]);
  expect(show.json()).toMatchObject({
    name: "decision-mediation",
    description,
    scope: "project",
    source,
    shadowed: [
      { scope: "home", source: join(personal, "decision-mediation.json") },
    ],
  });
  expect(cli(["show", "audit", "--json"]).json().scope).toBe("home");
  expect(cli(["show", "AUDIT"]).code).toBe(2);
  expect(await readdir(home)).toEqual(["workflows"]);
  const runs = [];
  for (const [name, scope] of [
    ["decision-mediation", "project"],
    ["decision_mediation", "home"],
    ["running-issue-pipelines", "home"],
  ]) {
    expect(cli(["show", name, "--json"]).json()).toMatchObject({ name, scope });
    expect(cli(["validate", name, "--cwd", home]).code).toBe(0);
    const execution = cli(["run", name, "--cwd", home]);
    expect(execution.code).toBe(0);
    const run = execution.json();
    expect(run.output).toEqual({ answer: 42 });
    runs.push(run);
  }
  expect(
    cli(["status", "--all"])
      .json()
      .map((r: { runId: string }) => r.runId)
      .sort(),
  ).toEqual(runs.map((run) => run.runId).sort());
  expect(cli(["list", "--json"]).out).toBe(json.out);
  await symlink(
    join(runs[0].journal, "run.json"),
    join(personal, "run-journal.json"),
  );
  const alias = cli(["list", "--json"]);
  expect(alias.code).toBe(2);
  expect(alias.json().invalid).toEqual([
    expect.objectContaining({
      name: "run-journal",
      error: expect.stringContaining("workflow journal"),
    }),
  ]);
});

test("invalid winners reserve names, unrelated rows survive and invalid rows are ordered by scope then name", async () => {
  await mkdir(project, { recursive: true });
  await mkdir(personal, { recursive: true });
  for (const name of ["z", "mismatched-name", "good"])
    await writeFile(join(personal, `${name}.json`), legacy);
  await writeFile(join(project, "z.json"), "{");
  await writeFile(
    join(project, "mismatched-name.json"),
    JSON.stringify({ ...graph, name: "mismatched_name" }),
  );
  await writeFile(
    join(personal, "a.json"),
    JSON.stringify({ version: 1, steps: { x: { prompt: "no agent" } } }),
  );
  const list = cli(["list", "--json"]);
  expect(list.code).toBe(2);
  expect(list.err.trim().split("\n")).toHaveLength(3);
  const invalid = [
    ["mismatched-name", "project", project],
    ["z", "project", project],
    ["a", "home", personal],
  ].map(([name, scope, dir]) => ({
    name,
    scope,
    source: join(dir, `${name}.json`),
    error: expect.any(String),
  }));
  expect(list.json()).toEqual({
    workflows: [{ name: "good", description: "" }],
    invalid,
  });
  expect(cli(["list"]).code).toBe(2);
  for (const command of ["run", "validate"]) {
    const failure = cli([command, "z"]);
    expect(failure.code).toBe(2);
    expect(failure.json().problems[0].message).toContain(
      join(project, "z.json"),
    );
  }
  const file = join(project, "mismatched-name.json");
  for (const arg of ["mismatched-name", file])
    expect(cli(["validate", arg]).json().problems[0]).toMatchObject({
      rule: "name-mismatch",
      message: `workflow name mismatch: ${file} declares "mismatched_name" but its file name is "mismatched-name"`,
    });
  expect(await readdir(personal)).toHaveLength(4);
});

test("resolved roots define both boundaries, later invalid entries are never shadows", async () => {
  await mkdir(join(cwd, ".taube"));
  await mkdir(home);
  const first = join(base, "first"),
    second = join(base, "second");
  await mkdir(first);
  await mkdir(second);
  await symlink(first, project, "dir");
  await symlink(second, personal, "dir");
  await writeFile(join(first, "ok.json"), legacy);
  await writeFile(join(second, "escape-root.json"), legacy);
  await symlink("../second/escape-root.json", join(first, "escape-root.json"));
  await symlink(join(first, "ok.json"), join(second, "homeEscape.json"));
  await symlink(join(first, "ok.json"), join(second, "ok.json"));
  await symlink(join(first, "missing"), join(first, "broken.json"));
  await mkdir(join(second, "directory.json"));
  expect(cli(["show", "ok", "--json"]).json()).toMatchObject({
    source: join(first, "ok.json"),
    scope: "project",
    shadowed: [],
  });
  expect(cli(["show", "escape-root"]).err).toContain(`escapes ${first}`);
  for (const name of ["escape-root", "homeEscape", "broken", "directory"])
    expect(cli(["show", name]).code).toBe(2);
  expect(cli(["list", "--json"]).json().invalid).toHaveLength(4);
  await rm(personal);
  await symlink(first, personal, "dir");
  expect(cli(["show", "ok", "--json"]).json()).toMatchObject({
    scope: "project",
    shadowed: [],
  });
  expect(cli(["list", "--json"]).json().invalid).toHaveLength(2);
});

test("path and stdin bypass discovery, including unavailable roots", async () => {
  await mkdir(home);
  await writeFile(personal, "not a directory");
  await writeFile(join(home, "my.task.json"), legacy);
  expect(cli(["list"]).code).toBe(1);
  for (const command of ["show", "validate", "run"])
    expect(cli([command, "missing"]).code).toBe(1);
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "local.json"), legacy);
  expect(cli(["show", "local", "--json"]).json().scope).toBe("project");
  expect(
    cli(["show", "my.task.json", "--cwd", home, "--json"]).json(),
  ).toMatchObject({
    name: "my.task",
    source: join(home, "my.task.json"),
    scope: "path",
    shadowed: [],
  });
  expect(cli(["show", "-", "--json"], legacy).json()).toMatchObject({
    name: "<stdin>",
    description: "",
    source: "<stdin>",
    scope: "stdin",
    shadowed: [],
  });
  expect(cli(["validate", "-"], legacy).json().ok).toBe(true);
  expect(
    cli(
      ["show", "-", "--json"],
      JSON.stringify({ ...graph, name: "anything" }),
    ).json().name,
  ).toBe("anything");
});

test("show walks repeat declarations, without expanding dynamic children, requiring values or resolving adapters", async () => {
  await mkdir(personal, { recursive: true });
  const ref = { $setting: "role" };
  const source = join(personal, "review.json");
  const definition = {
    version: 1,
    settings: {
      role: { type: "agent", default: "uninstalled", description: "Reviewer" },
      level: { type: "effort", required: true },
    },
    steps: {
      rounds: {
        repeat: { max: 2 },
        steps: {
          review: {
            prompt: "review",
            continue: "review",
            agent: ref,
            model: "pinned",
            effort: { $setting: "level" },
          },
        },
      },
      follow: { continue: "review", prompt: "more" },
      inspectDocs: {
        spread: "[1]",
        worktree: true,
        agent: ref,
        prompt: "inspect",
      },
      plan: { workflow: "$error('do not run')" },
    },
  };
  await writeFile(source, JSON.stringify(definition));
  expect(cli(["list"]).out).toBe("NAME  DESCRIPTION\nreview  \n");
  const omitted = { kind: "omitted" };
  const blank = { agent: omitted, model: omitted, effort: omitted };
  const agent = { kind: "default", setting: "role" };
  expect(cli(["show", "review", "--json"]).json()).toEqual({
    name: "review",
    description: "",
    scope: "home",
    source,
    shadowed: [],
    settings: [
      {
        name: "role",
        type: "agent",
        description: "Reviewer",
        required: false,
        default: "uninstalled",
        consumedBy: ["rounds#*.review", "inspectDocs[*]"],
      },
      {
        name: "level",
        type: "effort",
        required: true,
        description: "",
        consumedBy: ["rounds#*.review"],
      },
    ],
    steps: [
      { id: "rounds", ...blank },
      {
        id: "rounds#*.review",
        agent,
        model: { kind: "fixed", value: "pinned" },
        effort: { kind: "required", setting: "level" },
      },
      { id: "follow", ...blank },
      { id: "inspectDocs[*]", ...blank, agent },
      { id: "plan", ...blank },
    ],
  });
  const text = cli(["show", "review"]).out;
  for (const s of [
    source,
    "home",
    "fixed",
    "default",
    "required",
    "omitted",
    "Reviewer",
    "rounds#*.review",
    "inspectDocs[*]",
  ])
    expect(text).toContain(s);
  expect(await readdir(home)).toEqual(["workflows"]);
  expect(await readdir(personal)).toEqual(["review.json"]);
});
