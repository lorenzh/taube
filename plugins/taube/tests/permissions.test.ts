import { expect, test } from "claude-code/testing";

// `claude plugin validate` type-checks this file without timer globals or
// ES2024 library types; the test runtime provides the timers.
declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

function withResolvers<T>() {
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

for (const scenario of [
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
] as const) {
  test(scenario, async ($, on) => {
    const commands: string[] = [];
    const checks: unknown[] = [];
    const gates: unknown[] = [];
    const logged = withResolvers<string>();
    const approvalStarted = withResolvers<void>();
    const releaseApproval =
      scenario === "user allows after a slow approval"
        ? withResolvers<void>()
        : undefined;
    const legacy = scenario === "legacy CLI";
    const polls = legacy ? [list, legacyList, legacyList] : [list, list];
    const command = scenario === "auto denies PR" ? pr : push;
    const handoff = {
      session,
      request: requestId,
      option: "custom-code",
      command,
      cwd,
    };
    const mode = scenario.startsWith("auto")
      ? "auto"
      : scenario === "plan mode"
        ? "plan"
        : "default";
    const edit = scenario === "user rejects edit";
    const unknown = scenario === "user rejects unknown tool";
    const truncated = scenario === "user rejects truncated command";
    const noCwd = scenario === "user rejects Claude Bash without cwd";
    const preview =
      edit || truncated || unknown || noCwd || scenario === "missing action";
    const shell = {
      command,
      cwd: scenario === "different directory" ? "/elsewhere" : cwd,
      ...(scenario ===
      "user allows Claude Bash from an adapter that reports a cwd"
        ? { title: command, description: "Publish fixture branch" }
        : {}),
    };
    const action = edit
      ? { paths: ["/fixture/file.txt"] }
      : truncated
        ? { command: `${command} [truncated]`, cwd, truncated: true }
        : unknown || noCwd || scenario === "missing action"
          ? undefined
          : shell;
    const toolKind = edit ? "edit" : unknown ? "other" : "execute";
    const description = edit
      ? "Write file (edit)\nPaths: /fixture/file.txt"
      : unknown
        ? 'Look up fixture (other)\nInput: {"query": "widget"}'
        : `Run command (execute)\nCommand: ${truncated ? `${command} [truncated]` : command}\nDirectory: ${noCwd ? "unknown (adapter did not report it)" : shell.cwd}`;
    let opened = false;
    on("session.id", () => ({ value: caller }));
    on("session.cwd", () => ({ value: cwd }));
    on("session.surfaces", () => ({ value: ["terminal"] }));
    on("state.get", { plugin: "engine", key: "mode" }, () => ({
      value: { value: mode, version: 1 },
    }));
    on("settings.read", () => ({
      value: {
        hooks: {
          PreToolUse: [
            {
              matcher:
                scenario === "Bash preflight hook" ? "^Bash$" : "Read|Edit",
            },
          ],
        },
      },
    }));
    on("tool.check", { tool: "Bash" }, (_$, e) => {
      checks.push(e.input);
      const decision =
        command === pr || (scenario === "policy changes" && opened)
          ? "deny"
          : scenario === "auto asks"
            ? "ask"
            : "allow";
      return { decision };
    });
    on("ui.open", () => {
      opened = true;
      return { value: { isPlaced: true } };
    });
    on("ui.log", (_$, e) => {
      logged.resolve(e.text);
      return { value: undefined };
    });
    on("agent.call", async (_$, e) => {
      if (e.tool === "mcp__taube__grant_once") {
        gates.push(e.input);
        if (releaseApproval) {
          approvalStarted.resolve();
          await releaseApproval.promise;
        }
        if (scenario === "grant tool refuses") return { deny: "policy" };
        if (scenario === "wrong receipt")
          return { value: { result: "invented receipt" } };
        const authorized = await $.tool.run({
          tool: "mcp__taube__grant_once",
          tool_use_id: "fixture",
          ...e.input,
        });
        return { value: authorized };
      }
      if (e.tool !== "Bash") throw new Error("unexpected tool");
      commands.push(String(e.input.command));
      if (legacy && e.input.command === list)
        return {
          value: { isError: true, result: undefined, text: legacyError },
        };
      if (commands.length <= polls.length) {
        const options = [
          { optionId: "forever", kind: "allow_always" },
          { optionId: "no", kind: "reject_once" },
          { optionId: "other-no", kind: "reject_once" },
        ];
        if (scenario !== "persistent option only")
          options.unshift({ optionId: "custom-code", kind: "allow_once" });
        return {
          value: {
            result: {
              stdout: JSON.stringify({
                requests:
                  commands.length === polls.length - 1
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
      if (scenario === "expired" || scenario === "transport refuses")
        return { deny: "channel closed or denied" };
      return { value: { result: { stdout: '{"accepted":true}' } } };
    });
    const answer = await $.command.run({
      command: "taube-permissions",
      origin: { kind: "composer" },
      presentation: { isFullscreen: true, columns: 100 },
      args: `${session} ${dispatcher}`,
    });
    const direct = [
      "auto allows push",
      "auto denies PR",
      "different directory",
      "plan mode",
      "Bash preflight hook",
    ].includes(scenario);
    expect(opened).toBe(!direct);
    if (direct) expect(answer.text).toContain(description);
    const refuse = scenario === "user chooses second refusal";
    const cancel =
      scenario === "user cancels" || scenario === "persistent option only";
    if (opened) {
      expect(commands).toEqual(polls);
      const ui = await $.ui.mount(pane);
      expect(await ui.find({ key: `${requestId}:forever` })).toBeUndefined();
      if (preview)
        expect(
          await ui.find({ key: `${requestId}:custom-code` }),
        ).toBeUndefined();
      if (noCwd) {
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
        ).toMatch(
          /^[^\n]*\(option ID: custom-code, unavailable in this relay\)$/,
        );
      }
      const press = ui.press({
        key: cancel
          ? `cancel-${requestId}`
          : `${requestId}:${preview ? "no" : refuse ? "other-no" : "custom-code"}`,
      });
      if (releaseApproval) {
        await approvalStarted.promise;
        let timeout: unknown;
        const returnedWhilePending = await Promise.race([
          press.then(() => true),
          new Promise<false>((resolve) => {
            timeout = setTimeout(() => resolve(false), 2000);
          }),
        ]).finally(() => {
          clearTimeout(timeout);
          releaseApproval.resolve();
        });
        await press;
        await logged.promise;
        expect(returnedWhilePending).toBe(true);
      } else {
        await press;
      }
      const message = await logged.promise;
      await ui.unmount();
      expect(message).toMatch(
        scenario === "expired" || scenario === "transport refuses"
          ? /No confirmation/
          : releaseApproval
            ? /One-time grant accepted by Taube/
            : /accepted/,
      );
    }
    const blocked =
      preview ||
      [
        "policy changes",
        "auto denies PR",
        "grant tool refuses",
        "wrong receipt",
        "different directory",
        "missing action",
        "plan mode",
        "Bash preflight hook",
      ].includes(scenario);
    const choice = cancel
      ? "--cancel"
      : blocked
        ? "--option no"
        : refuse
          ? "--option other-no"
          : "--option custom-code";
    expect(commands).toEqual([
      ...polls,
      `taube sessions permission ${session} ${requestId} ${choice} ${scope}`,
    ]);
    for (const check of checks) expect(check).toEqual({ command });
    if (scenario.startsWith("auto")) expect(checks.length).toBeGreaterThan(0);
    const asksGate =
      !cancel &&
      !refuse &&
      (!blocked ||
        scenario === "grant tool refuses" ||
        scenario === "wrong receipt");
    expect(gates).toEqual(asksGate ? [handoff] : []);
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
