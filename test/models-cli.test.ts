import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/model-agent.ts");
const node = Bun.which("node") ?? "node";
const surfaceDefinitions = [
  ["codex", "codex", "codex-acp", "reasoning_effort"],
  ["claude", "claude", "claude-agent-acp", "effort"],
  ["grok", "grok-build", "grok", "reasoning_effort"],
] as const;
const ordinaryTargets = surfaceDefinitions.map(
  ([id, profile, launcher, effortOption]) => ({
    id,
    profile,
    effortOption,
    launcher: { command: launcher, onPath: false, source: "worktree-override" },
    authenticated: false,
    checkedAt: null,
  }),
);
let temporary: string;
let workspace: string;
let trace: string;
let state: string;
let bin: string;

async function configureAdapters(
  scenarios: Partial<Record<(typeof surfaceDefinitions)[number][0], string>>,
) {
  const agents = Object.fromEntries(
    surfaceDefinitions.flatMap(([id, profile]) => {
      const scenario = scenarios[id];
      return scenario
        ? [[profile, { argv: [process.execPath, peer, id, scenario] }]]
        : [];
    }),
  );
  await writeFile(join(workspace, ".acpxrc.json"), JSON.stringify({ agents }));
}

beforeEach(async () => {
  temporary = await realpath(
    await mkdtemp(join(tmpdir(), "taube-model-test-")),
  );
  workspace = join(temporary, "project with spaces");
  trace = join(temporary, "trace");
  state = join(temporary, "taube-home");
  bin = join(temporary, "bin");
  await Promise.all([workspace, trace, state, bin].map((path) => mkdir(path)));
  await configureAdapters({
    codex: "grouped",
    claude: "legacy",
    grok: "auth-required",
  });
});

afterEach(() => rm(temporary, { recursive: true, force: true }));

async function surfacesCommand(cwd: string, ...args: string[]) {
  const stdout = Bun.file(join(temporary, "stdout"));
  const stderr = Bun.file(join(temporary, "stderr"));
  const child = Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      "surfaces",
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        HOME: temporary,
        LOSOFT_TAUBE_HOME: state,
        PATH: bin,
        CODEX_PATH: undefined,
        TAUBE_TEST_MODEL_TRACE: trace,
      },
      timeout: 10_000,
      killSignal: "SIGKILL",
      stdin: new Blob(["This instruction must not reach an adapter."]),
      stdout,
      stderr,
    },
  );
  const status = await child.exited;
  const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
  return { status, err, out };
}

async function runSurfaces(cwd: string, ...args: string[]) {
  const { status, err, out } = await surfacesCommand(cwd, ...args);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  return JSON.parse(out);
}

test("plain surfaces preserves its output and never launches configured adapters", async () => {
  expect(await runSurfaces(workspace)).toEqual({ targets: ordinaryTargets });
  expect(await readdir(trace)).toEqual([]);
  expect(await readdir(state)).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "plain surfaces reports the effective launcher source",
  async () => {
    await configureAdapters({ codex: "private-override-argument" });
    for (const name of ["codex-acp", "npx", "grok"]) {
      await writeFile(
        join(bin, name),
        '#!/bin/sh\n: > "$TAUBE_TEST_MODEL_TRACE/launched"\n',
        { mode: 0o755 },
      );
    }
    const { targets } = await runSurfaces(workspace);
    expect(
      targets.map((target: { launcher: object }) => target.launcher),
    ).toEqual([
      { command: "codex-acp", onPath: true, source: "worktree-override" },
      { command: "claude-agent-acp", onPath: false, source: "pinned-npx" },
      { command: "grok", onPath: true, source: "path" },
    ]);
    expect(await readdir(trace)).toEqual([]);
  },
);

test("targeted discovery opens one session in the requested worktree", async () => {
  await configureAdapters({
    codex: "grouped",
    claude: "modes-only",
    grok: "legacy",
  });
  const result = await runSurfaces(
    temporary,
    "claude",
    "--models",
    "--cwd",
    relative(temporary, workspace),
  );
  expect(result).toEqual({
    targets: [
      {
        ...ordinaryTargets[1],
        modelIds: null,
        modelError: expect.stringMatching(/did not advertise model IDs/),
        modeIds: ["plan", "act"],
      },
    ],
  });
  expect(await readdir(trace)).toEqual(["claude"]);
  expect(await readFile(join(trace, "claude"), "utf8")).toBe(
    `spawn ${workspace}\ninitialize\nsession/new ${workspace}\n`,
  );
  expect(await readdir(state)).toEqual([]);
});

test("a broken override keeps its source and its launch details private", async () => {
  const argv = ["missing-private-launcher", "private-argument"];
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv } },
    }),
  );
  const result = await runSurfaces(workspace, "codex", "--models");
  expect(result).toEqual({
    targets: [
      {
        ...ordinaryTargets[0],
        modelIds: null,
        modelError:
          "Could not start the adapter. Check the launcher and working directory.",
      },
    ],
  });
  expect(await readdir(trace)).toEqual([]);
});

test("model discovery reports model IDs and isolates adapter failures", async () => {
  const response = await runSurfaces(
    temporary,
    "--models",
    "--cwd",
    relative(temporary, workspace),
  );
  const [codex, claude, grok] = ordinaryTargets;
  expect(response).toEqual({
    targets: [
      {
        ...codex,
        modelIds: ["standard-id", "fast[effort=high]"],
        modeIds: ["code"],
      },
      {
        ...claude,
        modelIds: ["legacy-id", "other-id"],
        modeIds: ["plan", "act"],
      },
      {
        ...grok,
        modelIds: null,
        modelError: expect.stringMatching(/auth|sign in/i),
      },
    ],
  });
  expect((await readdir(trace)).sort()).toEqual(["claude", "codex", "grok"]);
  const transcripts = await Promise.all(
    ["claude", "codex", "grok"].map((id) => readFile(join(trace, id), "utf8")),
  );
  for (const transcript of transcripts) {
    expect(transcript).toBe(
      `spawn ${workspace}\ninitialize\nsession/new ${workspace}\n`,
    );
  }
  expect(await readdir(state)).toEqual([]);
}, 15_000);

test("model discovery distinguishes empty advertisements, missing metadata and unavailable launchers", async () => {
  await configureAdapters({ codex: "empty", claude: "no-advertisement" });
  const { targets } = await runSurfaces(workspace, "--models");
  const [codex, claude, grok] = ordinaryTargets;
  expect(targets[0]).toEqual({ ...codex, modelIds: [] });
  expect(targets[1]).toEqual({
    ...claude,
    modelIds: null,
    modelError: expect.stringMatching(/.+/),
  });
  expect(targets[2]).toEqual({
    ...grok,
    launcher: { ...grok.launcher, source: "unavailable" },
    modelIds: null,
    modelError: expect.stringMatching(/launcher/i),
  });
}, 15_000);

test("effort discovery switches with the selector from the latest configuration snapshot", async () => {
  await configureAdapters({ codex: "efforts" });
  const result = await runSurfaces(
    temporary,
    "codex",
    "--models",
    "--efforts",
    "--cwd",
    relative(temporary, workspace),
  );
  expect(result.targets).toEqual([
    {
      ...ordinaryTargets[0],
      modelIds: ["standard-id", "fast[effort=high]", "basic"],
      efforts: {
        "standard-id": ["low"],
        "fast[effort=high]": ["high"],
        basic: [],
      },
    },
  ]);
  expect(await readdir(trace)).toEqual(["codex"]);
  expect(await readFile(join(trace, "codex"), "utf8")).toBe(
    `spawn ${workspace}\ninitialize\nsession/new ${workspace}\n` +
      "session/set_config_option\n".repeat(3),
  );
  expect(await readdir(state)).toEqual([]);
});

test("effort discovery retains successful models after one query fails", async () => {
  await configureAdapters({ codex: "effort-failure", claude: "legacy" });
  const { targets } = await runSurfaces(workspace, "--models", "--efforts");
  expect(targets[0]).toMatchObject({
    efforts: { "standard-id": ["low"], "fast[effort=high]": null, basic: [] },
    effortError: expect.any(String),
  });
  expect(targets[1].efforts).toEqual({ "legacy-id": [], "other-id": [] });
});

test("--efforts requires --models", async () => {
  const { status, err } = await surfacesCommand(workspace, "--efforts");
  expect(status).toBe(1);
  expect(err).toMatch(/--efforts requires --models/);
});

test("help marks --efforts experimental", async () => {
  const { out } = await surfacesCommand(workspace, "--help");
  expect(out).toMatch(/--efforts\s+.*experimental/i);
});
