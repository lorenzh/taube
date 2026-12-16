import "./fixtures/offline-registry.ts";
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
import overlay from "../src/registry-overlay.json" with { type: "json" };
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

import registryFixture from "./fixtures/offline-registry.json" with {
  type: "json",
};

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/model-agent.ts");
const node = Bun.which("node") ?? "node";
const surfaceDefinitions = [
  ["codex", "codex"],
  ["claude", "claude"],
  ["grok", "grok-build"],
] as const;
const registryEntries = registryFixture.agents.map((entry) => ({
  ...entry,
  "x-taube": overlay.find((patch) => patch.id === entry.id)?.["x-taube"],
}));
const ordinaryTargets = surfaceDefinitions.map(([id, profile], index) => {
  const entry = registryFixture.agents[index];
  return {
    id,
    profile,
    name: entry.name,
    registryId: entry.id,
    launcher: {
      command: process.execPath,
      onPath: false,
      source: "worktree-override",
    },
    registryVersion: entry.version,
    availability: "installed",
    available: true,
    installedOnlyEligible: true,
    authenticated: false,
    checkedAt: null,
  };
});
const probeDetails = {
  currentModelId: null,
  agentCapabilities: {},
  commandNames: null,
  configOptions: null,
  effortIds: null,
  modeIds: null,
};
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

async function runSurfaces(cwd: string, ...args: string[]) {
  const output = await mkdtemp(join(temporary, "output-"));
  const stdout = Bun.file(join(output, "stdout"));
  const stderr = Bun.file(join(output, "stderr"));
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
      timeout: scaled(10_000),
      killSignal: "SIGKILL",
      stdin: new Blob(["This instruction must not reach an adapter."]),
      stdout,
      stderr,
    },
  );
  const status = await child.exited;
  const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  return JSON.parse(out);
}

test("plain surfaces lists compact entries without launching adapters", async () => {
  expect(await runSurfaces(workspace)).toEqual({ targets: ordinaryTargets });
  expect(await readdir(trace)).toEqual([]);
  expect(await readdir(state)).toEqual([]);
});

test.each([
  { listing: "plain listing", args: [] },
  { listing: "bulk model discovery", args: ["--models"] },
  { listing: "targeted model discovery", args: ["claude", "--models"] },
])("surfaces --full adds only registry data to $listing", async ({ args }) => {
  const compact = await runSurfaces(workspace, ...args);
  const full = await runSurfaces(workspace, ...args, "--full");
  expect(full.targets.length).toBeGreaterThan(0);
  expect({
    ...full,
    targets: full.targets.map(
      ({ registry, ...target }: { registry: unknown; registryId: string }) => {
        expect(registry).toBeDefined();
        expect(registry).toEqual(
          registryEntries.find(({ id }) => id === target.registryId),
        );
        return target;
      },
    ),
  }).toEqual(compact);
});

test("a configured target uses its ID as its name in both views", async () => {
  await writeFile(
    join(state, "config.json"),
    JSON.stringify({ agents: { lab: { argv: [process.execPath, peer] } } }),
  );
  const compact = await runSurfaces(workspace);
  const full = await runSurfaces(workspace, "--full");
  const findLab = (target: { id: string }) => target.id === "lab";
  const lab = compact.targets.find(findLab);
  expect(lab).toMatchObject({ id: "lab", profile: "lab", name: "lab" });
  expect(lab).not.toHaveProperty("registryId");
  expect(lab).not.toHaveProperty("registry");
  expect(full.targets.find(findLab)).toEqual(lab);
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
      {
        command: process.execPath,
        onPath: false,
        source: "worktree-override",
      },
      { command: "claude-agent-acp", onPath: false, source: "unavailable" },
      { command: "grok", onPath: true, source: "path", verified: false },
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
        ...probeDetails,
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

test(
  "surfaces reports the missing override command without its arguments",
  async () => {
    const command = join(workspace, "missing-launcher");
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [command, "private-argument"] } },
      }),
    );
    const launcher = {
      ...ordinaryTargets[0].launcher,
      command,
      source: "unavailable",
    };
    const plain = await runSurfaces(workspace);
    expect(plain.targets[0]).toMatchObject({
      launcher,
      available: false,
      availability: "install-required",
      launchError: expect.stringContaining(command),
    });
    expect(JSON.stringify(plain)).not.toContain("private-argument");
    const result = await runSurfaces(workspace, "codex", "--models");
    expect(result).toEqual({
      targets: [
        {
          ...ordinaryTargets[0],
          launcher,
          launchError: expect.stringContaining(command),
          available: false,
          availability: "install-required",
          installedOnlyEligible: false,
          modelIds: null,
          modelError:
            "Could not start the adapter. Check the launcher and working directory.",
        },
      ],
    });
    expect(await readdir(trace)).toEqual([]);
  },
  scaled(15_000),
);

test(
  "model discovery reports model IDs and isolates adapter failures",
  async () => {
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
          ...probeDetails,
          configOptions: expect.arrayContaining([
            expect.objectContaining({ id: "depth", category: "thought_level" }),
          ]),
          effortOption: "depth",
          effortIds: ["low"],
          currentModelId: "standard-id",
          modelIds: ["standard-id", "fast[effort=high]"],
          modeIds: ["code"],
        },
        {
          ...claude,
          ...probeDetails,
          currentModelId: "legacy-id",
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
      ["claude", "codex", "grok"].map((id) =>
        readFile(join(trace, id), "utf8"),
      ),
    );
    for (const transcript of transcripts) {
      expect(transcript).toBe(
        `spawn ${workspace}\ninitialize\nsession/new ${workspace}\n`,
      );
    }
    expect(await readdir(state)).toEqual([]);
  },
  scaled(15_000),
);

test(
  "model discovery distinguishes empty advertisements, missing metadata and unavailable launchers",
  async () => {
    await configureAdapters({ codex: "empty", claude: "no-advertisement" });
    const { targets } = await runSurfaces(workspace, "--models");
    const [codex, claude, grok] = ordinaryTargets;
    expect(targets[0]).toEqual({
      ...codex,
      ...probeDetails,
      configOptions: expect.any(Array),
      commandNames: [],
      currentModelId: "standard-id",
      modelIds: [],
    });
    expect(targets[1]).toEqual({
      ...claude,
      ...probeDetails,
      modelIds: null,
      modelError: expect.stringMatching(/.+/),
    });
    expect(targets[2]).toEqual({
      ...grok,
      available: false,
      availability: "install-required",
      installedOnlyEligible: false,
      launcher: { command: "grok", onPath: false, source: "unavailable" },
      modelIds: null,
      modelError: expect.stringMatching(/install.*grok/i),
    });
  },
  scaled(15_000),
);

test("model discovery reports an exit status without exposing adapter stderr", async () => {
  await configureAdapters({ codex: "exit-before-session" });
  const {
    targets: [target],
  } = await runSurfaces(workspace, "codex", "--models");
  expect(target.modelIds).toBeNull();
  expect(target.modelError).toBe(
    "The adapter exited with status 3 before it opened an ACP session.",
  );
  for (const detail of [
    "fixture-secret-from-stderr",
    "adapter.example.invalid",
    temporary,
  ]) {
    expect(target.modelError).not.toContain(detail);
  }
});

test.skipIf(process.platform === "win32")(
  "model discovery reports the signal that ended the adapter",
  async () => {
    await configureAdapters({ codex: "signal-before-session" });
    const {
      targets: [target],
    } = await runSurfaces(workspace, "codex", "--models");
    expect(target.modelIds).toBeNull();
    expect(target.modelError).toBe(
      "The adapter was terminated by SIGTERM before it opened an ACP session.",
    );
  },
);

test("model discovery reports a closed connection when cleanup ends a live adapter", async () => {
  await configureAdapters({ codex: "close-stdout" });
  const {
    targets: [target],
  } = await runSurfaces(workspace, "codex", "--models");
  expect(target.modelIds).toBeNull();
  expect(target.modelError).toBe("ACP connection closed");
});

test("configured probes isolate invalid, missing, unknown, empty and ACP error results", async () => {
  const agent = (scenario: string) => ({
    argv: [process.execPath, peer, scenario, scenario],
  });
  await writeFile(
    join(state, "config.json"),
    JSON.stringify({
      agents: {
        invalid: { command: "fake --acp" },
        missing: { argv: ["missing-adapter"] },
        unknown: agent("no-advertisement"),
        empty: agent("empty"),
        denied: agent("auth-required"),
      },
    }),
  );
  const { targets } = await runSurfaces(workspace, "--models");
  expect(targets.slice(3)).toMatchObject([
    {
      id: "invalid",
      modelIds: null,
      modelError: expect.stringContaining("agents.invalid.argv"),
    },
    {
      id: "missing",
      modelIds: null,
      modelError: expect.stringContaining("Cannot find an executable"),
    },
    { id: "unknown", modelIds: null, effortIds: null, commandNames: null },
    { id: "empty", modelIds: [], effortIds: null, commandNames: [] },
    {
      id: "denied",
      modelIds: null,
      modelError: expect.stringMatching(/-32000.*Authentication required/),
    },
  ]);
});
