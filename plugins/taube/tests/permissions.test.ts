import type { EngineInterface } from "claude-code";
import { expect, test } from "claude-code/testing";

// `claude plugin validate` type-checks this file without timer globals or
// ES2024 library types; the test runtime provides the timers.
declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

interface Resolvers<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function withResolvers<T>(): Resolvers<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const session = "c1328466-d061-4ecc-aaab-559a94a5de05";
const caller = "b1328466-d061-4ecc-aaab-559a94a5de05";
const requestId = "f1328466-d061-4ecc-aaab-559a94a5de05";
const pane = {
  plugin: "taube",
  component: "Pane",
  requestId: "taube-acp-permission",
  surface: "terminal",
  viewport: { columns: 100, rows: 30 },
  props: {
    title: "Taube permission",
    isFocused: true,
    bodyColumns: 60,
    placement: "inline",
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const;

const push = "git push origin HEAD:refs/heads/fixture";
const pr = "gh pr create --draft --title Fixture --body Fixture";
const cwd = "/fixture";
const dispatcher = "editor's queue";
const scope = `--caller-harness claude --caller-session-id ${caller} --dispatcher='editor'\\''s queue'`;
const list = `taube sessions permissions ${session} --wait --include-action --report-finished ${scope}`;
const legacyList = `taube sessions permissions ${session} --wait --include-action ${scope}`;
const unsupportedFlag = "taube: Unknown option '--report-finished'";
const legacyError = `Exit code 1\n${unsupportedFlag}. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "--report-finished"`;

const scenarios = [
  "user allows",
  "legacy CLI",
  "user allows after a slow approval",
  // A hypothetical Claude adapter that reports a cwd for Bash.
  "user allows Claude Bash from an adapter that reports a cwd",
  // The real claude-agent-acp reports no cwd, so the CLI sends no action.
  "user rejects Claude Bash without cwd",
  "user rejects edit",
  "user rejects unknown tool",
  "user rejects truncated command",
  "user cancels",
  "user chooses second refusal",
  "expired",
  "transport refuses",
  "policy changes",
  "auto allows push",
  "auto denies PR",
  "auto asks",
  "grant tool refuses",
  "wrong receipt",
  "different directory",
  "missing action",
  "plan mode",
  "Bash preflight hook",
  "persistent option only",
] as const;
type Scenario = (typeof scenarios)[number];

type TestBody = Extract<
  Parameters<typeof test>[1],
  (...args: never[]) => unknown
>;
type Host = Parameters<TestBody>[0];
type On = Parameters<TestBody>[1];
// What the host answers for an agent call: a tool result or a refusal.
type AgentCallAnswer =
  | { value: Awaited<ReturnType<EngineInterface["agent"]["call"]>> }
  | { deny: string };

function mountPane($: Host) {
  return $.ui.mount(pane);
}

type Pane = Awaited<ReturnType<typeof mountPane>>;

// The host answers these without opening the permission pane.
const directScenarios: readonly Scenario[] = [
  "auto allows push",
  "auto denies PR",
  "different directory",
  "plan mode",
  "Bash preflight hook",
];
// Besides the previews, the relay refuses the request in these scenarios.
const blockingScenarios: readonly Scenario[] = [
  "policy changes",
  "auto denies PR",
  "grant tool refuses",
  "wrong receipt",
  "different directory",
  "missing action",
  "plan mode",
  "Bash preflight hook",
];
// The channel refuses the answer in these scenarios.
const refusedScenarios: readonly Scenario[] = ["expired", "transport refuses"];

function hostMode(scenario: Scenario) {
  if (scenario.startsWith("auto")) return "auto";
  return scenario === "plan mode" ? "plan" : "default";
}

interface ListedRequest {
  preview: boolean;
  noCwd: boolean;
  action: object | undefined;
  toolKind: string;
  description: string;
}

function shellAction(scenario: Scenario, command: string) {
  return {
    command,
    cwd: scenario === "different directory" ? "/elsewhere" : cwd,
    ...(scenario ===
    "user allows Claude Bash from an adapter that reports a cwd"
      ? { title: command, description: "Publish fixture branch" }
      : {}),
  };
}

// The request the CLI lists for a scenario. A preview cannot be granted.
function listedRequest(scenario: Scenario, command: string): ListedRequest {
  if (scenario === "user rejects edit")
    return {
      preview: true,
      noCwd: false,
      action: { paths: ["/fixture/file.txt"] },
      toolKind: "edit",
      description: "Write file (edit)\nPaths: /fixture/file.txt",
    };
  if (scenario === "user rejects unknown tool")
    return {
      preview: true,
      noCwd: false,
      action: undefined,
      toolKind: "other",
      description: 'Look up fixture (other)\nInput: {"query": "widget"}',
    };
  const shell = shellAction(scenario, command);
  const truncated = scenario === "user rejects truncated command";
  const noCwd = scenario === "user rejects Claude Bash without cwd";
  const withoutAction = noCwd || scenario === "missing action";
  const shown = truncated ? `${command} [truncated]` : command;
  const truncatedAction = { command: shown, cwd, truncated: true };
  return {
    preview: truncated || withoutAction,
    noCwd,
    action: truncated ? truncatedAction : withoutAction ? undefined : shell,
    toolKind: "execute",
    description: `Run command (execute)\nCommand: ${shown}\nDirectory: ${noCwd ? "unknown (adapter did not report it)" : shell.cwd}`,
  };
}

function relayChoice(cancel: boolean, blocked: boolean, refuse: boolean) {
  if (cancel) return "--cancel";
  if (blocked) return "--option no";
  return refuse ? "--option other-no" : "--option custom-code";
}

function pressedKey(cancel: boolean, preview: boolean, refuse: boolean) {
  if (cancel) return `cancel-${requestId}`;
  if (preview) return `${requestId}:no`;
  return `${requestId}:${refuse ? "other-no" : "custom-code"}`;
}

// How the relay answers: the pressed key, the CLI choice and whether it asks
// the grant tool.
function relayAnswer(scenario: Scenario, preview: boolean) {
  const refuse = scenario === "user chooses second refusal";
  const cancel =
    scenario === "user cancels" || scenario === "persistent option only";
  const blocked = preview || blockingScenarios.includes(scenario);
  const gateRefuses =
    scenario === "grant tool refuses" || scenario === "wrong receipt";
  return {
    choice: relayChoice(cancel, blocked, refuse),
    pressed: pressedKey(cancel, preview, refuse),
    asksGate: !cancel && !refuse && (!blocked || gateRefuses),
  };
}

function scenarioCase(scenario: Scenario) {
  const legacy = scenario === "legacy CLI";
  const command = scenario === "auto denies PR" ? pr : push;
  const request = listedRequest(scenario, command);
  return {
    scenario,
    legacy,
    command,
    request,
    polls: legacy ? [list, legacyList, legacyList] : [list, list],
    mode: hostMode(scenario),
    direct: directScenarios.includes(scenario),
    ...relayAnswer(scenario, request.preview),
  };
}

type Case = ReturnType<typeof scenarioCase>;

interface Run {
  commands: string[];
  checks: unknown[];
  gates: unknown[];
  logged: Resolvers<string>;
  approvalStarted: Resolvers<void>;
  releaseApproval: Resolvers<void> | undefined;
  opened: boolean;
}

function toolCheckDecision(c: Case, opened: boolean) {
  if (c.command === pr || (c.scenario === "policy changes" && opened))
    return "deny";
  return c.scenario === "auto asks" ? "ask" : "allow";
}

// Holds a slow approval until the test releases it. Returns the answer of a
// grant tool that fails, or undefined to run the real grant tool.
async function failedGrant(
  c: Case,
  run: Run,
): Promise<AgentCallAnswer | undefined> {
  if (run.releaseApproval) {
    run.approvalStarted.resolve();
    await run.releaseApproval.promise;
  }
  if (c.scenario === "grant tool refuses") return { deny: "policy" };
  if (c.scenario === "wrong receipt")
    return { value: { result: "invented receipt" } };
  return undefined;
}

function listAnswer(c: Case, commands: string[]): AgentCallAnswer {
  const options = [
    { optionId: "forever", kind: "allow_always" },
    { optionId: "no", kind: "reject_once" },
    { optionId: "other-no", kind: "reject_once" },
  ];
  if (c.scenario !== "persistent option only")
    options.unshift({ optionId: "custom-code", kind: "allow_once" });
  const { toolKind, description, action } = c.request;
  return {
    value: {
      result: {
        stdout: JSON.stringify({
          requests:
            commands.length === c.polls.length - 1
              ? []
              : [
                  {
                    requestId,
                    toolKind,
                    description,
                    toolTitle: "Read",
                    options,
                    action,
                  },
                ],
        }),
      },
    },
  };
}

function bashAnswer(
  c: Case,
  commands: string[],
  command: unknown,
): AgentCallAnswer {
  commands.push(String(command));
  if (c.legacy && command === list)
    return {
      value: { isError: true, result: undefined, text: legacyError },
    };
  if (commands.length <= c.polls.length) return listAnswer(c, commands);
  if (refusedScenarios.includes(c.scenario))
    return { deny: "channel closed or denied" };
  return { value: { result: { stdout: '{"accepted":true}' } } };
}

function registerHost($: Host, on: On, c: Case, run: Run) {
  on("session.id", () => ({ value: caller }));
  on("session.cwd", () => ({ value: cwd }));
  on("session.surfaces", () => ({ value: ["terminal"] }));
  on("state.get", { plugin: "engine", key: "mode" }, () => ({
    value: { value: c.mode, version: 1 },
  }));
  on("settings.read", () => ({
    value: {
      hooks: {
        PreToolUse: [
          {
            matcher:
              c.scenario === "Bash preflight hook" ? "^Bash$" : "Read|Edit",
          },
        ],
      },
    },
  }));
  on("tool.check", { tool: "Bash" }, (_$, e) => {
    run.checks.push(e.input);
    return { decision: toolCheckDecision(c, run.opened) };
  });
  on("ui.open", () => {
    run.opened = true;
    return { value: { isPlaced: true } };
  });
  on("ui.log", (_$, e) => {
    run.logged.resolve(e.text);
    return { value: undefined };
  });
  on("agent.call", async (_$, e) => {
    if (e.tool === "mcp__taube__grant_once") {
      run.gates.push(e.input);
      const failed = await failedGrant(c, run);
      if (failed) return failed;
      const authorized = await $.tool.run({
        tool: "mcp__taube__grant_once",
        tool_use_id: "fixture",
        ...e.input,
      });
      return { value: authorized };
    }
    if (e.tool !== "Bash") throw new Error("unexpected tool");
    return bashAnswer(c, run.commands, e.input.command);
  });
}

async function expectMissingDirectoryNotice(ui: Pane) {
  expect((await ui.find({ type: "Text" }))?.text).toContain(
    `Directory: unknown (adapter did not report it)\nThe adapter did not supply a grantable shell action. The relay requires an explicit directory`,
  );
  // Match the stable part; the label before it may be reworded.
  expect(
    (
      await ui.find({
        type: "Text",
        text: /\(option ID: custom-code, unavailable in this relay\)/,
      })
    )?.text,
  ).toMatch(/^[^\n]*\(option ID: custom-code, unavailable in this relay\)$/);
}

// A slow approval must not hold the pane: the press returns while the grant
// tool is still pending.
async function settlePress(press: Promise<unknown>, run: Run) {
  const release = run.releaseApproval;
  if (!release) {
    await press;
    return;
  }
  await run.approvalStarted.promise;
  let timeout: unknown;
  const returnedWhilePending = await Promise.race([
    press.then(() => true),
    new Promise<false>((resolve) => {
      timeout = setTimeout(() => resolve(false), 2000);
    }),
  ]).finally(() => {
    clearTimeout(timeout);
    release.resolve();
  });
  await press;
  await run.logged.promise;
  expect(returnedWhilePending).toBe(true);
}

function expectedLog(c: Case, run: Run) {
  if (refusedScenarios.includes(c.scenario)) return /No confirmation/;
  return run.releaseApproval ? /One-time grant accepted by Taube/ : /accepted/;
}

async function answerInPane($: Host, c: Case, run: Run) {
  expect(run.commands).toEqual(c.polls);
  const ui = await mountPane($);
  expect(await ui.find({ key: `${requestId}:forever` })).toBeUndefined();
  if (c.request.preview)
    expect(await ui.find({ key: `${requestId}:custom-code` })).toBeUndefined();
  if (c.request.noCwd) await expectMissingDirectoryNotice(ui);
  await settlePress(ui.press({ key: c.pressed }), run);
  const message = await run.logged.promise;
  await ui.unmount();
  expect(message).toMatch(expectedLog(c, run));
}

for (const scenario of scenarios) {
  test(scenario, async ($, on) => {
    const c = scenarioCase(scenario);
    const run: Run = {
      commands: [],
      checks: [],
      gates: [],
      logged: withResolvers<string>(),
      approvalStarted: withResolvers<void>(),
      releaseApproval:
        scenario === "user allows after a slow approval"
          ? withResolvers<void>()
          : undefined,
      opened: false,
    };
    registerHost($, on, c, run);
    const answer = await $.command.run({
      command: "taube-permissions",
      origin: { kind: "composer" },
      presentation: { isFullscreen: true, columns: 100 },
      args: `${session} ${dispatcher}`,
    });
    expect(run.opened).toBe(!c.direct);
    if (c.direct) expect(answer.text).toContain(c.request.description);
    if (run.opened) await answerInPane($, c, run);
    expect(run.commands).toEqual([
      ...c.polls,
      `taube sessions permission ${session} ${requestId} ${c.choice} ${scope}`,
    ]);
    for (const check of run.checks)
      expect(check).toEqual({ command: c.command });
    if (scenario.startsWith("auto"))
      expect(run.checks.length).toBeGreaterThan(0);
    const handoff = {
      session,
      request: requestId,
      option: "custom-code",
      command: c.command,
      cwd,
    };
    expect(run.gates).toEqual(c.asksGate ? [handoff] : []);
  });
}

test("the pane labels options by kind when an option ID is cancel", async ($, on) => {
  // Codex offers its one-time refusal under the option ID "cancel".
  const options = [
    { optionId: "allow", kind: "allow_once" },
    { optionId: "allow-always", kind: "allow_always" },
    { optionId: "cancel", kind: "reject_once" },
    { optionId: "reject-always", kind: "reject_always" },
  ];
  const commands: string[] = [];
  let log: (text: string) => void = () => {};
  const logged = new Promise<string>((resolve) => {
    log = resolve;
  });
  on("session.id", () => ({ value: caller }));
  on("session.cwd", () => ({ value: cwd }));
  on("session.surfaces", () => ({ value: ["terminal"] }));
  on("state.get", { plugin: "engine", key: "mode" }, () => ({
    value: { value: "default", version: 1 },
  }));
  on("settings.read", () => ({ value: {} }));
  on("tool.check", { tool: "Bash" }, () => ({ decision: "allow" }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("ui.log", (_$, e) => {
    log(e.text);
    return { value: undefined };
  });
  on("agent.call", (_$, e) => {
    if (e.tool !== "Bash") throw new Error("unexpected tool");
    commands.push(String(e.input.command));
    return {
      value: {
        result: {
          stdout:
            commands.length === 1
              ? JSON.stringify({
                  requests: [
                    {
                      requestId,
                      toolKind: "execute",
                      description: `Run command (execute)\nCommand: ${push}\nDirectory: ${cwd}`,
                      toolTitle: "Run command",
                      options,
                      action: { command: push, cwd },
                    },
                  ],
                })
              : '{"accepted":true}',
        },
      },
    };
  });
  await $.command.run({
    command: "taube-permissions",
    origin: { kind: "composer" },
    presentation: { isFullscreen: true, columns: 100 },
    args: `${session} ${dispatcher}`,
  });
  const ui = await $.ui.mount(pane);
  const own = await ui.find({ key: `cancel-${requestId}` });
  expect(own?.props.label).toBe("Cancel dispatch");
  expect((await ui.find({ key: `${requestId}:allow` }))?.props.label).toBe(
    "Allow once (option ID: allow)",
  );
  const refusal = await ui.find({ key: `${requestId}:cancel` });
  expect(refusal?.props.label).toBe("Reject once (option ID: cancel)");
  for (const unavailable of [
    "Allow always (option ID: allow-always, unavailable in this relay)",
    "Reject always (option ID: reject-always, unavailable in this relay)",
  ])
    expect(await ui.find({ text: unavailable })).toBeDefined();
  expect(await ui.find({ key: `${requestId}:allow-always` })).toBeUndefined();
  expect(await ui.find({ key: `${requestId}:reject-always` })).toBeUndefined();
  await ui.press({ key: `${requestId}:cancel` });
  expect(await logged).toMatch(/accepted the refusal/);
  await ui.unmount();
  expect(commands).toEqual([
    list,
    `taube sessions permission ${session} ${requestId} --option cancel ${scope}`,
  ]);
});

test("a headless caller cannot open or answer a request", async ($, on) => {
  on("session.surfaces", () => ({ value: [] }));
  const answer = await $.command.run({
    command: "taube-permissions",
    args: session,
    origin: { kind: "composer" },
    presentation: { isFullscreen: false, columns: 80 },
  });
  expect(answer.text).toMatch(/calling Claude Code terminal/);
});

for (const scenario of [
  "finished",
  "scope mismatch",
  "Bash denied",
  "unrelated CLI option",
  "Bash error quoting the command output",
] as const) {
  test(`permission list reports ${scenario}`, async ($, on) => {
    on("session.surfaces", () => ({ value: ["terminal"] }));
    on("session.id", () => ({ value: caller }));
    on("agent.call", (_$, e) => {
      expect(e.tool).toBe("Bash");
      expect(e.input.command).toBe(list);
      if (scenario === "Bash denied") return { deny: legacyError };
      return {
        value:
          scenario === "finished"
            ? { result: { stdout: '{"finished":true}' } }
            : {
                isError: true,
                text:
                  scenario === "unrelated CLI option"
                    ? "Exit code 1\ntaube: Unknown option '--include-action'"
                    : scenario === "Bash error quoting the command output"
                      ? `Bash hook blocked this command.\n${legacyError}`
                      : "No live permission channel in this caller and dispatcher scope.",
              },
      };
    });
    const answer = await $.command.run({
      command: "taube-permissions",
      args: `${session} ${dispatcher}`,
      origin: { kind: "composer" },
      presentation: { isFullscreen: true, columns: 100 },
    });
    expect(answer.text).toBe(
      scenario === "finished"
        ? "The Taube job has finished."
        : "Could not read the live permission channel. Check the caller scope and Bash permission.",
    );
  });
}

test("calling the grant tool alone cannot authorize an ACP request", async ($) => {
  const response = await $.tool.run({
    tool: "mcp__taube__grant_once",
    tool_use_id: "unrelated",
    session,
    request: requestId,
    option: "custom-code",
    command: push,
    cwd,
  });
  expect(response.deny).toMatch(/No matching grant/);
});
