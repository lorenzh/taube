import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { unavailableCallerTools } from "./fixtures/caller-tools.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/agent.ts");
const selectionAgent = resolve(
  import.meta.dir,
  "../fixtures/selection-agent.ts",
);
const node = Bun.which("node") ?? "node";
const dispatch = ["dispatch", "codex"];
const jsonDispatch = [...dispatch, "--output", "json"];
const defaults = {
  requested: { model: null, effort: null },
  confirmed: { model: "standard", effort: "low" },
};
const holdStdin = `
const { spawn } = require("node:child_process");
const [input, command, ...args] = process.argv.slice(1);
const child = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"] });
child.stdin.on("error", () => {});
child.stdin.write(input);
child.on("exit", (status) => { process.exitCode = status ?? 1; });
setTimeout(() => child.kill("SIGKILL"), 6000).unref();
`;
const children: ReturnType<typeof Bun.spawn>[] = [];
let home: string;
let workspace: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-dispatch-io-"));
  workspace = join(home, "workspace");
  await mkdir(workspace);
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv: [process.execPath, peer, "codex"] } },
    }),
  );
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  }
  await Promise.all(children.splice(0).map((child) => child.exited));
  await rm(home, { recursive: true, force: true });
});

async function startCli(
  args: string[],
  { input = "", holdInput = false, signedOut = false } = {},
) {
  const files = await mkdtemp(join(home, "cli-"));
  const stdin = Bun.file(join(files, "stdin"));
  const stdout = Bun.file(join(files, "stdout"));
  const stderr = Bun.file(join(files, "stderr"));
  await Bun.write(stdin, holdInput ? "" : input);
  const command = [
    node,
    "--disable-warning=ExperimentalWarning",
    "--experimental-strip-types",
    cli,
    ...args,
  ];
  const child = Bun.spawn(
    holdInput ? [node, "-e", holdStdin, "--", input, ...command] : command,
    {
      cwd: workspace,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        HOME: home,
        LOSOFT_TAUBE_HOME: join(home, "state"),
        TAUBE_FIXTURE_SIGNED_OUT: signedOut ? "1" : undefined,
      },
      timeout: scaled(8_000),
      killSignal: "SIGKILL",
      stdin,
      stdout,
      stderr,
    },
  );
  children.push(child);
  return { child, stdout, stderr };
}

async function result({
  child,
  stdout,
  stderr,
}: Awaited<ReturnType<typeof startCli>>) {
  const status = await child.exited;
  const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
  return { status, out, err };
}

function selectionAdapterArgv(replies: readonly unknown[], exitCode = 0) {
  return [
    process.execPath,
    selectionAgent,
    JSON.stringify(replies),
    String(exitCode),
  ];
}

test(
  "dispatch takes --prompt verbatim without waiting for stdin",
  async () => {
    const prompt = '  explicit "prompt" <&>\n\n';
    const run = await startCli([...dispatch, "--prompt", prompt], {
      input: "different stdin instruction",
      holdInput: true,
    });
    const { status, out, err } = await result(run);
    expect({ status, err }).toEqual({ status: 0, err: "" });
    const reply = JSON.parse(out);
    expect(reply.instruction).toBe(prompt);
    expect(out).toBe(JSON.stringify(reply));
  },
  scaled(12_000),
);

test(
  "dispatch --output text streams raw assistant text before the turn ends",
  async () => {
    const run = await startCli([...dispatch, "--output", "text"], {
      input: "wait",
    });
    const deadline = Date.now() + 5_000;
    let out = "";
    do {
      out = await run.stdout.text();
      if (out || run.child.exitCode !== null || run.child.signalCode !== null)
        break;
      await Bun.sleep(20);
    } while (Date.now() < deadline);
    expect(out).toBe("ready");
    expect(run.child.exitCode).toBeNull();
    run.child.kill("SIGTERM");
    expect((await result(run)).out).toBe("ready");
  },
  scaled(12_000),
);

test(
  "dispatch --output json preserves stdin and returns the raw text and both session IDs",
  async () => {
    const input = "  instruction from stdin\n\n";
    const { status, out, err } = await result(
      await startCli(jsonDispatch, { input }),
    );
    expect({ status, err }).toEqual({ status: 0, err: "" });
    const envelope = JSON.parse(out);
    const assistant = JSON.parse(envelope.text);
    expect(assistant.instruction).toBe(input);
    expect(assistant.dispatcher).toEqual(expect.any(String));
    expect(assistant.sessionId).toEqual(expect.any(String));
    expect(envelope).toEqual({
      promptDelivered: true,
      callerTools: unavailableCallerTools("unsupported_transport"),
      dispatchDefaults: expect.objectContaining({
        target: "codex",
        sources: expect.objectContaining({ output: "cli" }),
      }),
      sessionMode: { requested: null, applied: null },
      resultFile: null,
      resultFileSource: null,
      reportedModelSource: "unavailable",
      target: "codex",
      sessionId: assistant.dispatcher,
      acpSessionId: assistant.sessionId,
      selection: { ...defaults, confirmedAt: expect.any(String) },
      startedAt: expect.any(String),
      finishedAt: expect.any(String),
      timing: expect.any(Object),
      status: "completed",
      exitCode: 0,
      text: JSON.stringify(assistant),
      error: null,
    });
  },
  scaled(12_000),
);

test(
  "dispatch --output json reports runtime failures and preserves partial assistant text",
  async () => {
    const broken = join(home, "broken");
    const missingLauncher = join(broken, "missing-launcher");
    await mkdir(broken);
    await writeFile(
      join(broken, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [missingLauncher] } },
      }),
    );
    const [cancelled, signedOut, setup, empty, blankPrompt] = await Promise.all(
      [
        startCli([...jsonDispatch, "--prompt", "cancelled"]).then(result),
        startCli([...jsonDispatch, "--prompt", "hello"], {
          signedOut: true,
        }).then(result),
        startCli([...jsonDispatch, "--cwd", broken], {
          input: "setup failure",
        }).then(result),
        startCli(jsonDispatch).then(result),
        startCli([...jsonDispatch, "--model", "fast", "--prompt", "   "], {
          input: "must not fall back to this",
        }).then(result),
      ],
    );
    expect(cancelled.status).toBe(130);
    expect(JSON.parse(cancelled.out)).toEqual({
      promptDelivered: true,
      callerTools: unavailableCallerTools("unsupported_transport"),
      dispatchDefaults: expect.any(Object),
      sessionMode: { requested: null, applied: null },
      target: "codex",
      sessionId: expect.any(String),
      acpSessionId: expect.any(String),
      selection: { ...defaults, confirmedAt: expect.any(String) },
      startedAt: expect.any(String),
      finishedAt: expect.any(String),
      timing: expect.any(Object),
      status: "interrupted",
      resultFile: null,
      resultFileSource: null,
      reportedModelSource: "unavailable",
      exitCode: 130,
      text: "partial",
      failure: { code: "stop_reason", stopReason: "cancelled" },
      error: expect.stringMatching(/cancel/i),
    });
    for (const [run, sessionId, message, failure] of [
      [
        signedOut,
        expect.any(String),
        /auth|sign in/i,
        { code: "auth_required", acpErrorCode: -32000 },
      ],
      [
        setup,
        expect.any(String),
        /spawn .*missing-launcher ENOENT/i,
        { code: "adapter_launch_failed", errno: "ENOENT" },
      ],
      [empty, null, /instruction|prompt/i, { code: "prompt_empty" }],
      [blankPrompt, null, /instruction|prompt/i, { code: "prompt_empty" }],
    ] as const) {
      expect(run.status).toBe(1);
      expect(JSON.parse(run.out)).toEqual({
        promptDelivered: false,
        dispatchDefaults: expect.any(Object),
        target: "codex",
        sessionId,
        ...(sessionId
          ? {
              sessionMode: { requested: null, applied: null },
              startedAt: expect.any(String),
              finishedAt: expect.any(String),
              timing: expect.any(Object),
              // A run that never reached the capability probe reports no
              // verified profile; a run without a record reports nothing.
              callerTools: unavailableCallerTools("unverified_profile"),
            }
          : {}),
        acpSessionId: null,
        selection: {
          requested: {
            model: run === blankPrompt ? "fast" : null,
            effort: null,
          },
          confirmed: { model: null, effort: null },
        },
        status: "failed",
        resultFile: null,
        resultFileSource: null,
        reportedModelSource: "unavailable",
        exitCode: 1,
        text: "",
        failure,
        error: expect.stringMatching(message),
      });
    }
  },
  scaled(12_000),
);

test.each([
  ["close stdout during a turn", { code: "transport_closed" }],
  ["exit before completion", { code: "transport_closed" }],
  ["max_tokens", { code: "stop_reason", stopReason: "max_tokens" }],
  ["reject after usage", undefined],
] as const)("dispatch classifies %s", async (prompt, failure) => {
  const { status, out } = await result(
    await startCli([...jsonDispatch, "--prompt", prompt]),
  );
  expect(status).toBe(1);
  expect(JSON.parse(out).promptDelivered).toBe(true);
  expect(JSON.parse(out).failure).toEqual(failure);
});

test.skipIf(process.platform === "win32")(
  "dispatch reports the signal that ended the adapter",
  async () => {
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: {
          codex: {
            argv: [
              process.execPath,
              "-e",
              'process.kill(process.pid, "SIGTERM")',
            ],
          },
        },
      }),
    );
    const { status, out } = await result(
      await startCli([...jsonDispatch, "--prompt", "test"]),
    );
    expect(status).toBe(143);
    expect(JSON.parse(out)).toMatchObject({
      status: "interrupted",
      failure: { code: "adapter_exited", signal: "SIGTERM" },
    });
  },
);

test.each([0, 1, 4])(
  "dispatch keeps the sign-in hint when the adapter exits with status %i",
  async (adapterExitCode) => {
    const replies = [
      { rpcError: { code: -32000, message: "Authentication required" } },
    ];
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: {
          codex: { argv: selectionAdapterArgv(replies, adapterExitCode) },
        },
      }),
    );
    const { status, out } = await result(
      await startCli([...jsonDispatch, "--prompt", "test"]),
    );
    expect(status).toBe(adapterExitCode || 1);
    expect(JSON.parse(out)).toMatchObject({
      status: "failed",
      exitCode: status,
      failure: { code: "auth_required", acpErrorCode: -32000 },
      error: "Authentication required. Sign in to codex before dispatching.",
    });
    expect(
      await Bun.file(join(home, "state", "auth", "codex.json")).json(),
    ).toMatchObject({ authenticated: false, method: "dispatch" });
  },
);

test.each([
  { stage: "at startup", script: "process.exit(3)" },
  {
    stage: "after initialize",
    script: `
const { writeSync } = require("node:fs");
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "session/new") process.exit(3);
  if (method !== "initialize") throw new Error("Unexpected request: " + method);
  const result = { protocolVersion: 1, agentCapabilities: {} };
  writeSync(1, JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`,
  },
])(
  "dispatch reports the adapter exit status for a crash $stage",
  async ({ script }) => {
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [process.execPath, "-e", script] } },
      }),
    );
    const { status, out } = await result(
      await startCli([...jsonDispatch, "--prompt", "test"]),
    );
    expect(status).toBe(3);
    expect(JSON.parse(out)).toMatchObject({
      status: "failed",
      exitCode: 3,
      failure: { code: "adapter_exited", exitCode: 3 },
      error: "adapter exited with status 3",
    });
  },
);

test.each([
  { stage: "right after the prompt response", exit: "process.exit(1);" },
  { stage: "when stdin closes", exit: "" },
])(
  "dispatch keeps a completed turn when the adapter exits with status 1 $stage",
  async ({ exit }) => {
    const script = `
const { writeSync } = require("node:fs");
const { createInterface } = require("node:readline");
const send = (message) =>
  writeSync(1, JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (method === "initialize")
      return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") return send({ id, result: { sessionId: "acp" } });
    if (method !== "session/prompt") throw new Error("Unexpected request: " + method);
    send({
      method: "session/update",
      params: {
        sessionId: "acp",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "finished answer" },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
    ${exit}
  })
  .on("close", () => process.exit(1));`;
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [process.execPath, "-e", script] } },
      }),
    );
    const { status, out, err } = await result(
      await startCli([...jsonDispatch, "--prompt", "test"]),
    );
    expect(status).toBe(0);
    const envelope = JSON.parse(out);
    expect(envelope).toMatchObject({
      status: "completed",
      exitCode: 0,
      error: null,
      text: "finished answer",
    });
    expect(envelope.failure).toBeUndefined();
    expect(err).toContain(
      "taube: warning: adapter exited with status 1 after the turn completed",
    );
    const stored = await Bun.file(
      join(home, "state", "sessions", `${envelope.sessionId}.json`),
    ).json();
    expect(stored.session).toMatchObject({ status: "completed", exitCode: 0 });
  },
  scaled(15000),
);

test(
  "dispatch rejects an invalid output format and malformed flags before registering a session",
  async () => {
    const [invalid, malformed] = await Promise.all([
      startCli([...dispatch, "--output", "invalid"], { input: "hello" }).then(
        result,
      ),
      startCli([...jsonDispatch, "--prompt"], { input: "hello" }).then(result),
    ]);
    expect(invalid.status).toBe(1);
    expect(invalid.out).toBe("");
    expect(invalid.err).toContain("--output");
    expect(malformed.status).toBe(1);
    expect(malformed.err).toContain("--prompt");
    expect(JSON.parse(malformed.out)).toMatchObject({
      sessionId: null,
      status: "failed",
      promptDelivered: false,
      errorCode: "invalid_arguments",
      error: expect.stringContaining("--prompt"),
    });
    const sessions = await result(await startCli(["sessions", "--all"]));
    expect(sessions.status).toBe(0);
    expect(JSON.parse(sessions.out)).toEqual({ sessions: [] });
  },
  scaled(12_000),
);

function configOptions(model: string | null, effort: string | null) {
  // Category-based selectors with distinct IDs and display names.
  return [
    {
      id: "engine",
      category: "model",
      values: ["standard", "fast"],
      currentValue: model,
    },
    {
      id: "thinking",
      category: "thought_level",
      values: ["low", "high"],
      currentValue: effort,
    },
  ].map(({ values, currentValue, ...selector }) => ({
    ...selector,
    type: "select",
    name: selector.id,
    ...(currentValue === null ? {} : { currentValue }),
    options: values.map((value) => ({ value, name: value.toUpperCase() })),
  }));
}

const modern = {
  sessionId: "acp",
  configOptions: configOptions("standard", "low"),
};
const legacy = {
  sessionId: "acp",
  models: {
    currentModelId: "standard",
    availableModels: [{ modelId: "fast" }],
  },
};
test.each([
  {
    name: "an unknown legacy model reports the advertised IDs",
    flags: ["--model", "unknown"],
    replies: [legacy],
    methods: [],
    requested: { model: "unknown", effort: null },
    confirmed: { model: "standard", effort: null },
    failure: { code: "model_unavailable", model: "unknown" },
    error: /--model "unknown".*Advertised models: "fast"/,
  },
  {
    name: "missing model options point to targeted discovery",
    flags: ["--model", "unknown"],
    replies: [{ sessionId: "acp" }],
    methods: [],
    requested: { model: "unknown", effort: null },
    confirmed: { model: null, effort: null },
    failure: { code: "model_unavailable", model: "unknown" },
    error: /taube surfaces codex --models/,
  },
  {
    name: "an unsupported effort reports the advertised values from groups",
    flags: ["--effort", "max"],
    replies: [
      {
        ...modern,
        configOptions: [
          modern.configOptions[0],
          {
            ...modern.configOptions[1],
            options: [
              {
                group: "effort-levels",
                name: "Effort levels",
                options: modern.configOptions[1].options,
              },
            ],
          },
        ],
      },
    ],
    methods: [],
    requested: { model: null, effort: "max" },
    confirmed: { model: "standard", effort: "low" },
    failure: { code: "effort_unavailable", effort: "max" },
    error:
      'The adapter does not advertise --effort "max". Advertised efforts: "low", "high".',
  },
  {
    name: "an unsupported effort with no option points to targeted discovery",
    flags: ["--effort", "max"],
    replies: [{ ...modern, configOptions: modern.configOptions.slice(0, 1) }],
    methods: [],
    requested: { model: null, effort: "max" },
    confirmed: { model: "standard", effort: null },
    failure: { code: "effort_unavailable", effort: "max" },
    error:
      'The adapter does not advertise --effort "max". The adapter advertises no effort option. Run taube surfaces codex --models in the dispatch working directory.',
  },
  {
    name: "an unsupported effort reports an option with no values",
    flags: ["--effort", "max"],
    replies: [
      {
        ...modern,
        configOptions: [
          modern.configOptions[0],
          { ...modern.configOptions[1], options: [] },
        ],
      },
    ],
    methods: [],
    requested: { model: null, effort: "max" },
    confirmed: { model: "standard", effort: "low" },
    failure: { code: "effort_unavailable", effort: "max" },
    error:
      'The adapter does not advertise --effort "max". The effort option advertises no values.',
  },
  {
    name: "model and effort are both confirmed after the model enables an effort selector",
    flags: ["--model", "fast", "--effort", "high"],
    replies: [
      { sessionId: "acp", configOptions: modern.configOptions.slice(0, 1) },
      { configOptions: configOptions("fast", "low") },
      { configOptions: configOptions("fast", "high") },
    ],
    methods: [
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ],
    requested: { model: "fast", effort: "high" },
    confirmed: { model: "fast", effort: "high" },
  },
  {
    name: "a model ID with an effort suffix supplies no effort confirmation",
    flags: [],
    replies: [
      {
        sessionId: "acp",
        configOptions: configOptions("fast[effort=high]", null),
      },
    ],
    methods: ["session/prompt"],
    requested: { model: null, effort: null },
    confirmed: { model: "fast[effort=high]", effort: null },
  },
  {
    name: "effort changes the default model",
    flags: ["--effort", "high"],
    replies: [modern, { configOptions: configOptions("fast", "high") }],
    methods: ["session/set_config_option", "session/prompt"],
    requested: { model: null, effort: "high" },
    confirmed: { model: "fast", effort: "high" },
  },
  {
    name: "a categorized effort option wins over an uncategorized legacy ID",
    flags: ["--effort", "high"],
    replies: [
      {
        ...modern,
        configOptions: [
          {
            ...modern.configOptions[1],
            id: "reasoning_effort",
            category: undefined,
            options: [{ value: "low", name: "Low" }],
          },
          ...modern.configOptions,
        ],
      },
      { configOptions: configOptions("standard", "high") },
    ],
    methods: ["session/set_config_option", "session/prompt"],
    requested: { model: null, effort: "high" },
    confirmed: { model: "standard", effort: "high" },
  },
  {
    name: "an uncategorized legacy effort ID still works",
    flags: ["--effort", "high"],
    replies: ["low", "high"].map((effort) => {
      const [model, option] = configOptions("standard", effort);
      return {
        ...modern,
        configOptions: [
          model,
          { ...option, id: "effort", category: undefined },
        ],
      };
    }),
    methods: ["session/set_config_option", "session/prompt"],
    requested: { model: null, effort: "high" },
    confirmed: { model: "standard", effort: "high" },
  },
  {
    name: "a model mismatch stops before the effort setter and prompt",
    flags: ["--model", "fast", "--effort", "high"],
    replies: [modern, modern],
    methods: ["session/set_config_option"],
    requested: { model: "fast", effort: "high" },
    confirmed: { model: "standard", effort: "low" },
    failure: { code: "model_unavailable", model: "fast" },
    error: /--model fast.*standard/,
  },
  {
    name: "an effort mismatch stops before the prompt",
    flags: ["--effort", "high"],
    replies: [modern, modern],
    methods: ["session/set_config_option"],
    requested: { model: null, effort: "high" },
    confirmed: { model: "standard", effort: "low" },
    failure: { code: "effort_unavailable", effort: "high" },
    error: /--effort high.*low/,
  },
  {
    name: "the effort reply changes a previously confirmed explicit model",
    flags: ["--model", "fast", "--effort", "high"],
    replies: [
      modern,
      { configOptions: configOptions("fast", "low") },
      { configOptions: configOptions("standard", "high") },
    ],
    methods: ["session/set_config_option", "session/set_config_option"],
    requested: { model: "fast", effort: "high" },
    confirmed: { model: "standard", effort: "high" },
    failure: { code: "model_unavailable", model: "fast" },
    error: /--model fast.*standard/,
  },
  {
    name: "missing current values stay unknown despite advertised choices",
    flags: ["--model", "fast"],
    replies: [modern, { configOptions: configOptions(null, null) }],
    methods: ["session/set_config_option", "session/prompt"],
    requested: { model: "fast", effort: null },
    confirmed: { model: null, effort: null },
  },
  {
    name: "legacy session reports its default",
    flags: [],
    replies: [legacy],
    methods: ["session/prompt"],
    requested: { model: null, effort: null },
    confirmed: { model: "standard", effort: null },
  },
  {
    name: "legacy setter acknowledgement leaves the new model unknown",
    flags: ["--model", "fast"],
    replies: [legacy, {}],
    methods: ["session/set_model", "session/prompt"],
    requested: { model: "fast", effort: null },
    confirmed: { model: null, effort: null },
  },
  {
    name: "legacy setter confirms via a config update preceding its acknowledgement",
    flags: ["--model", "fast"],
    replies: [
      legacy,
      {
        notify: {
          sessionId: "acp",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: configOptions("fast", "high"),
          },
        },
      },
    ],
    methods: ["session/set_model", "session/prompt"],
    requested: { model: "fast", effort: null },
    confirmed: { model: "fast", effort: "high" },
  },
  {
    name: "legacy setter reports its new model",
    flags: ["--model", "fast"],
    replies: [legacy, { models: { currentModelId: "fast" } }],
    methods: ["session/set_model", "session/prompt"],
    requested: { model: "fast", effort: null },
    confirmed: { model: "fast", effort: null },
  },
  {
    name: "legacy setter reports a different model",
    flags: ["--model", "fast"],
    replies: [legacy, { currentModelId: "standard" }],
    methods: ["session/set_model"],
    requested: { model: "fast", effort: null },
    confirmed: { model: "standard", effort: null },
    failure: { code: "model_unavailable", model: "fast" },
    error: /--model fast.*standard/,
  },
  {
    name: "model mismatch survives adapter exit status 1",
    flags: ["--model", "fast"],
    replies: [legacy, { currentModelId: "standard" }],
    methods: ["session/set_model"],
    requested: { model: "fast", effort: null },
    confirmed: { model: "standard", effort: null },
    adapterExitCode: 1,
    failure: { code: "model_unavailable", model: "fast" },
    error: /^Requested --model fast, but the adapter confirmed standard\.$/,
  },
  {
    name: "adapter RPC error survives exit even when it matches the close error",
    flags: ["--model", "fast"],
    replies: [
      legacy,
      { rpcError: { code: -32603, message: "ACP connection closed" } },
    ],
    methods: ["session/set_model"],
    requested: { model: "fast", effort: null },
    confirmed: { model: "standard", effort: null },
    adapterExitCode: 4,
    failure: { code: "model_unavailable", model: "fast", acpErrorCode: -32603 },
    error: /^ACP connection closed$/,
  },
])(
  "dispatch selection: $name",
  async ({
    flags,
    replies,
    methods,
    requested,
    confirmed,
    failure,
    error,
    adapterExitCode = 0,
  }) => {
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: {
          codex: { argv: selectionAdapterArgv(replies, adapterExitCode) },
        },
      }),
    );
    const { out, status } = await result(
      await startCli([...jsonDispatch, ...flags, "--prompt", "test"]),
    );
    expect(status).toBe(adapterExitCode || (error ? 1 : 0));
    const envelope = JSON.parse(out);
    expect(envelope.exitCode).toBe(status);
    expect(envelope.selection).toMatchObject({ requested, confirmed });
    if (typeof error === "string") expect(envelope.error).toBe(error);
    else if (error) expect(envelope.error).toMatch(error);
    const stored = await Bun.file(
      join(home, "state", "sessions", `${envelope.sessionId}.json`),
    ).json();
    expect(stored.session.selection).toEqual(envelope.selection);
    expect(envelope.failure).toEqual(failure);
    expect(stored.session.failure).toEqual(failure);
    const trace = await Bun.file(join(workspace, "methods")).text();
    expect(trace.trimEnd().split("\n")).toEqual([
      "initialize",
      "session/new",
      ...methods,
    ]);
  },
  scaled(15000),
);

test.each([
  ["observed model", "adapter", 0],
  ["mixed models", "ambiguous", 0],
  ["turn usage only", "unavailable", 0],
  ["reject after usage", "adapter", 1],
] as const)(
  "dispatch, list and wait retain evidence for %s",
  async (prompt, source, status) => {
    const run = await result(
      await startCli([
        ...jsonDispatch,
        "--model",
        "standard",
        "--prompt",
        prompt,
      ]),
    );
    expect(run.status).toBe(status);
    const reply = JSON.parse(run.out);
    const listed = await result(await startCli(["sessions", "list", "--all"]));
    const waited = await result(
      await startCli(["sessions", "wait", reply.sessionId, "--all"]),
    );
    const concrete = source === "adapter" ? "concrete-1" : undefined;
    const stored = await Bun.file(
      join(home, "state", "sessions", `${reply.sessionId}.json`),
    ).json();
    for (const record of [
      stored.session,
      reply,
      JSON.parse(listed.out).sessions[0],
      JSON.parse(waited.out).sessions[0],
    ]) {
      expect(record.selection.requested.model).toBe("standard");
      expect(record.selection.confirmed.model).toBe("standard");
      expect(record.reportedModelSource).toBe(source);
      expect(record.reportedModel).toBe(concrete);
      expect(record.reportedModels).toEqual(
        source === "ambiguous"
          ? Array.from({ length: 8 }, (_, n) => `concrete-${n + 1}`)
          : undefined,
      );
    }
    const history = await result(
      await startCli(["sessions", "turns", reply.sessionId, "--all"]),
    );
    expect(JSON.parse(history.out).turns[0].reportedModel).toBe(concrete);
  },
);
const modes = (value: string, offered = "acceptEdits") => ({
  configOptions: [
    {
      id: "mode",
      type: "select",
      category: "mode",
      name: "Mode",
      currentValue: value,
      options: [{ name: "Accept edits", value: offered }],
    },
  ],
});
const nativeModes = {
  modes: {
    currentModeId: "default",
    availableModes: [{ name: "Accept edits", id: "acceptEdits" }],
  },
};
const changed = (sessionId: string, currentModeId = "acceptEdits") => ({
  notify: {
    sessionId,
    update: {
      sessionUpdate: "current_mode_update",
      currentModeId,
    },
  },
});
test.each([
  {
    name: "config reply",
    initial: modes("default"),
    reply: modes("acceptEdits"),
  },
  {
    name: "setter rejection",
    initial: modes("default"),
    reply: { rpcError: { code: -32602, message: "PRIVATE_ERROR" } },
    code: "mode_unconfirmed",
  },
  {
    name: "setter rejection followed by adapter exit status 1",
    initial: modes("default"),
    reply: { rpcError: { code: -32602, message: "PRIVATE_ERROR" } },
    code: "mode_unconfirmed",
    adapterExitCode: 1,
  },
  {
    name: "conflicting effective mode reports",
    initial: modes("default"),
    reply: { ...changed("acp", "bypassPermissions"), ...modes("acceptEdits") },
    code: "mode_unconfirmed",
  },
  {
    name: "bare reply despite matching initial mode",
    initial: modes("acceptEdits"),
    reply: {},
    code: "mode_unconfirmed",
  },
  {
    name: "effective mode differs",
    initial: modes("default"),
    reply: modes("bypassPermissions"),
    code: "mode_unconfirmed",
  },
  {
    name: "similar display label and wrong value",
    initial: modes("default", "accept-edits"),
    code: "mode_unavailable",
  },
  {
    name: "adapter without mode support",
    initial: {},
    code: "mode_unavailable",
  },
  { name: "native mode update", initial: nativeModes, reply: changed("acp") },
  {
    name: "another session's mode update",
    initial: nativeModes,
    reply: changed("foreign"),
    code: "mode_unconfirmed",
  },
])(
  "--accept-edits on a custom target requires exact advertisement and confirmation: $name",
  async ({ initial, reply, code, adapterExitCode = 0 }) => {
    const replies = [{ sessionId: "acp", ...initial }, reply];
    await mkdir(join(home, "state"));
    await writeFile(
      join(home, "state", "config.json"),
      JSON.stringify({
        agents: {
          custom: {
            argv: selectionAdapterArgv(replies, adapterExitCode),
          },
        },
      }),
    );
    const run = await result(
      await startCli([
        "dispatch",
        "custom",
        "--accept-edits",
        "--output",
        "json",
        "--prompt",
        "test",
      ]),
    );
    expect(run.status).toBe(adapterExitCode || (code ? 1 : 0));
    const envelope = JSON.parse(run.out);
    expect(envelope.exitCode).toBe(run.status);
    expect(envelope.failure?.code).toBe(code);
    if (code === "mode_unavailable")
      expect(envelope.error).toContain(
        "does not advertise the acceptEdits mode",
      );
    if (code === "mode_unconfirmed")
      expect(envelope.error).toBe(
        "The adapter did not confirm the acceptEdits mode.",
      );
    if (reply && "rpcError" in reply) {
      expect(envelope.failure).toEqual({ code, acpErrorCode: -32602 });
      expect(run.out + run.err).not.toContain("PRIVATE_ERROR");
    }
    const trace = (await Bun.file(join(workspace, "methods")).text())
      .trimEnd()
      .split("\n");
    const config = "configOptions" in initial;
    expect(trace).toEqual([
      "initialize",
      "session/new",
      ...(reply
        ? [config ? "session/set_config_option" : "session/set_mode"]
        : []),
      ...(code ? [] : ["session/prompt"]),
    ]);
    if (reply) {
      expect(await Bun.file(join(workspace, "mode-requests")).json()).toEqual({
        sessionId: "acp",
        ...(config
          ? { configId: "mode", value: "acceptEdits" }
          : { modeId: "acceptEdits" }),
      });
    }
  },
  scaled(15000),
);

for (const stop of [false, true]) {
  test.skipIf(process.platform !== "linux")(
    `Claude background sleep ends when dispatch ${stop ? "is stopped" : "completes"}`,
    async () => {
      await writeFile(
        join(workspace, ".acpxrc.json"),
        JSON.stringify({
          agents: { claude: { argv: [process.execPath, peer, "claude"] } },
        }),
      );
      const run = await startCli([
        "dispatch",
        "claude",
        "--prompt",
        stop ? "hold background sleep" : "background sleep",
      ]);
      const marker = Bun.file(join(workspace, "background.json"));
      const alive = async () => {
        const { pid, tag } = await marker.json();
        try {
          const argv = await readFile(`/proc/${pid}/cmdline`, "utf8");
          return argv.split("\0")[0] === tag;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      };
      try {
        if (stop) {
          const deadline = Date.now() + 6000;
          while (
            !(await run.stdout.text()).includes("ready") &&
            Date.now() < deadline
          )
            await Bun.sleep(20);
          expect(await alive()).toBe(true);
          run.child.kill("SIGTERM");
        }
        const { out, status } = await result(run);
        expect(out).toBe("ready");
        expect(status).toBe(stop ? 143 : 0);
        expect(await alive()).toBe(false);
      } finally {
        if ((await marker.exists()) && (await alive())) {
          process.kill((await marker.json()).pid, "SIGKILL");
        }
      }
    },
    scaled(12000),
  );
}
