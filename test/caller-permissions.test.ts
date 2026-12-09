import { expect, test } from "bun:test";
import {
  CallerPermissions,
  journalSubject,
  permissionAction,
  permissionPresentation,
} from "../src/caller-permissions.ts";
import type { PermissionEvent } from "../src/contract.ts";

import { permissionDecision, permissionRequest } from "../src/turn-events.ts";

const option = {
  kind: "allow_once",
  optionId: "yes",
  name: "ignored",
} as const;
const presentation = {
  toolKind: "execute",
  toolTitle: "Run command",
  subject: "Command: git push origin fixture\nDirectory: /repo",
} as const;

test("unanswered permission expires and rejects late selection", async () => {
  const event = permissionRequest(
    { sessionId: "s", toolCall: { toolCallId: "tool" }, options: [option] },
    {},
  );
  let settled: PermissionEvent | undefined;
  const start = Date.now();
  const broker = new CallerPermissions(100);
  const pending = broker.request(
    presentation,
    [option],
    new AbortController().signal,
    undefined,
    event.requestId,
    {
      admitted(expiresAt) {
        event.expiresAt = expiresAt;
      },
      decided(by) {
        settled = permissionDecision(event, by);
      },
    },
  );
  const [entry] = broker.handle({ action: "list" })?.requests ?? [];
  expect(Date.parse(entry.expiresAt)).toBeGreaterThanOrEqual(start + 100);
  expect(Date.parse(entry.expiresAt)).toBeLessThanOrEqual(Date.now() + 100);
  expect(await pending).toBeUndefined();
  expect(settled).toMatchObject({
    ...event,
    outcome: "expired",
    decidedBy: "expiry",
    decidedAt: expect.any(String),
    expiresAt: entry.expiresAt,
    optionId: null,
    optionKind: null,
  });
  expect(
    broker.handle({
      action: "select",
      requestId: entry.requestId,
      optionId: "yes",
    }),
  ).toEqual({ error: "unknown_request" });
  expect(broker.handle({ action: "list" })).toEqual({ requests: [] });
});

test("cancelled ACP requests and unsupported menus cannot be selected", async () => {
  const broker = new CallerPermissions();
  const controller = new AbortController();
  for (const options of [
    [],
    [option, option],
    [{ ...option, optionId: "private path" }],
  ]) {
    expect(
      await broker.request(presentation, options, controller.signal),
    ).toBeUndefined();
  }
  const pending = broker.request(presentation, [option], controller.signal);
  controller.abort();
  expect(await pending).toBeUndefined();
  expect(broker.handle({ action: "list" })).toEqual({ requests: [] });
});

test("the default description is available alongside the optional structured action", async () => {
  const broker = new CallerPermissions();
  const action = { command: "git push origin fixture", cwd: "/repo" };
  const pending = broker.request(
    presentation,
    [option],
    new AbortController().signal,
    action,
  );
  const [entry] = broker.handle({ action: "list" })?.requests ?? [];
  expect(entry).not.toHaveProperty("action");
  expect(entry.description).toBe(
    `Run command (execute)\n${presentation.subject}`,
  );
  expect(broker.handle({ action: "list-actions" })).toEqual({
    requests: [{ ...entry, action }],
  });
  broker.close();
  expect(await pending).toBeUndefined();
  expect(broker.handle({ action: "list-actions" })).toEqual({ requests: [] });
});

test("requests without a concrete subject are cancelled before listing", async () => {
  const broker = new CallerPermissions();
  for (const [kind, rawInput] of [
    ["other", {}],
    ["edit", { content: "private file contents" }],
  ] as const) {
    const view = permissionPresentation(
      { toolCallId: "opaque", title: "Use tool?", rawInput },
      kind,
    );
    expect(
      await broker.request(view, [option], new AbortController().signal),
    ).toBeUndefined();
  }
  expect(broker.handle({ action: "list" })).toEqual({ requests: [] });
});

test("delete and move descriptions list paths and fetch descriptions show the URL", () => {
  const call = {
    toolCallId: "tool",
    locations: [{ path: "/from" }, { path: "/to" }],
  };
  for (const kind of ["delete", "move"] as const) {
    expect(permissionPresentation(call, kind).subject).toBe(
      "Paths: /from, /to",
    );
  }
  expect(
    permissionPresentation(
      {
        toolCallId: "diff",
        content: [{ type: "diff", path: "/from", newText: "private contents" }],
      },
      "edit",
    ).subject,
  ).toBe("Paths: /from");
  expect(
    permissionPresentation(
      {
        toolCallId: "fetch",
        rawInput: {
          url: "https://example.invalid/page",
          prompt: "Describe the page",
        },
      },
      "fetch",
    ).subject,
  ).toBe("URL: https://example.invalid/page");
});

test("a full permission queue fits in one datagram with actions and default descriptions", async () => {
  const broker = new CallerPermissions();
  const call = {
    toolCallId: "exec",
    kind: "execute",
    title: 'π"'.repeat(1000),
    rawInput: { command: 'π"\\'.repeat(3000), cwd: "/repo" },
  } as const;
  const view = permissionPresentation(call, "execute");
  const action = permissionAction(call);
  const options = Array.from({ length: 12 }, (_, index) => ({
    ...option,
    optionId: String(index).padEnd(96, "X"),
  }));
  const signal = new AbortController().signal;
  const pending = Array.from({ length: 12 }, () =>
    broker.request(view, options, signal, action),
  );
  try {
    const result = broker.handle({ action: "list-actions" });
    expect(result?.requests).toHaveLength(12);
    for (const entry of result?.requests ?? [])
      expect(new Date(entry.expiresAt).toISOString()).toBe(entry.expiresAt);
    expect(result?.requests?.[0].description).toContain(
      "[truncated]\nDirectory: /repo",
    );
    const response = { receipt: crypto.randomUUID(), result };
    // AES-GCM adds a 12-byte nonce and a 16-byte tag.
    expect(
      Buffer.byteLength(JSON.stringify(response)) + 28,
    ).toBeLessThanOrEqual(65507);
  } finally {
    broker.close();
    await Promise.all(pending);
  }
});

test("shell policy requires the complete structured request", () => {
  const action = { command: "gh pr create --draft", cwd: "/repo" };
  const call = {
    toolCallId: "exec",
    kind: "execute",
    title: "Read",
    rawInput: action,
  } as const;
  expect(permissionAction(call)).toEqual(action);
  for (const rawInput of [
    {},
    { command: action.command },
    { ...action, cwd: "relative" },
    { ...action, env: {} },
    { ...action, url: "https://example.invalid" },
    { ...action, additionalPermissions: {} },
    { ...action, command: "line\nline" },
  ])
    expect(permissionAction({ ...call, rawInput })).toBeUndefined();
  expect(permissionAction({ ...call, kind: "read" })).toBeUndefined();
  expect(
    permissionAction({
      ...call,
      content: [
        { type: "content", content: { type: "text", text: "more access" } },
      ],
    }),
  ).toBeUndefined();
});

test("Claude Bash actions require an explicit cwd and expose their presentation", () => {
  // The pinned Claude adapter renders the Bash description in content as well.
  const command = "git status --short";
  const description = "Check working tree";
  const call = {
    toolCallId: "toolu_fixture",
    name: "Bash",
    status: "pending",
    rawInput: { command, description },
    title: command,
    kind: "execute",
    content: [
      { type: "content", content: { type: "text", text: description } },
    ],
  } as const;
  expect(
    permissionAction(
      {
        ...call,
        rawInput: { ...call.rawInput, cwd: "/repo" },
        content: [...call.content],
      },
      true,
    ),
  ).toEqual({
    command,
    cwd: "/repo",
    title: command,
    description,
  });
  expect(permissionAction({ ...call, content: [] })).toBeUndefined();
  expect(
    permissionAction(
      {
        ...call,
        name: "PowerShell",
        content: [],
        rawInput: { command, cwd: "/repo" },
      },
      true,
    ),
  ).toBeUndefined();
  expect(
    permissionAction(
      {
        ...call,
        content: [],
        rawInput: {
          command,
          cwd: "/repo",
          description,
          dangerouslyDisableSandbox: true,
        },
      },
      true,
    ),
  ).toBeUndefined();
});

test("Claude Bash requests are display-only when the directory is unreported after cd", () => {
  for (const command of ["mkdir -p sub && cd sub", "touch inner.txt"]) {
    const call = {
      toolCallId: command,
      name: "Bash",
      kind: "execute",
      rawInput: { command },
    } as const;
    expect(permissionAction(call, true)).toBeUndefined();
    expect(permissionPresentation(call, "execute").subject).toBe(
      `Command: ${command}\nDirectory: unknown (adapter did not report it)`,
    );
  }
});

test.each([
  [
    false,
    { additionalPermissions: { fileSystem: { write: ["/etc"] } } },
    '"/etc"',
  ],
  [
    true,
    { dangerouslyDisableSandbox: true },
    '"dangerouslyDisableSandbox": true',
  ],
] as const)(
  "execute descriptions show extra sandbox inputs (Claude: %s)",
  (claude, extra, detail) => {
    const call = {
      toolCallId: "exec",
      kind: "execute",
      rawInput: {
        command: `true # ${"x".repeat(3000)}`,
        cwd: "/repo",
        ...extra,
      },
    } as const;
    expect(permissionAction(call, claude)).toBeUndefined();
    const subject = permissionPresentation(call, "execute").subject;
    expect(subject).toContain("\nInput: ");
    expect(subject).toContain(detail);
  },
);

test("array commands show POSIX-quoted arguments and directory", () => {
  const command = ["tool", "AZaz09_./:=@%+,-", "", "two words", "it's", "$VAR"];
  const call = { toolCallId: "exec", rawInput: { command, cwd: "/repo" } };
  expect(permissionPresentation(call, "execute").subject).toBe(
    "Command: tool AZaz09_./:=@%+,- '' 'two words' 'it'\\''s' '$VAR'\nDirectory: /repo",
  );
});

test("array commands redact both sensitive flag forms before quoting", () => {
  const command = [
    "tool",
    "--token=s'ecret",
    "--api-key",
    "private value",
    "end",
  ];
  const call = { toolCallId: "exec", rawInput: { command } };
  expect(permissionPresentation(call, "execute").subject).toBe(
    "Command: tool '--token=[redacted]' --api-key '[redacted]' end\nDirectory: unknown (adapter did not report it)",
  );
});

test("include-action omits the action for array commands", async () => {
  const call = {
    toolCallId: "exec",
    kind: "execute",
    rawInput: { command: ["git", "status"], cwd: "/repo" },
  } as const;
  const broker = new CallerPermissions();
  try {
    broker.request(
      permissionPresentation(call, call.kind),
      [option],
      new AbortController().signal,
      permissionAction(call),
    );
    const requests = broker.handle({ action: "list-actions" })?.requests;
    expect(requests).toHaveLength(1);
    expect(requests?.[0]).not.toHaveProperty("action");
  } finally {
    broker.close();
  }
});

test("mixed and empty command arrays keep the generic input description", () => {
  for (const command of [["git", 42], []]) {
    const call = { toolCallId: "exec", rawInput: { command } };
    expect(permissionPresentation(call, "execute").subject).toBe(
      `Input: {"command": [${command.map((arg) => JSON.stringify(arg)).join(", ")}]}`,
    );
  }
});

test("input previews redact credential keys and both forms of credential flags", () => {
  const subject = permissionPresentation(
    {
      toolCallId: "tool",
      rawInput: {
        env: { GH_PAT: "secret-one", AUTH: "secret-two" },
        args: [
          "--password",
          "secret-three",
          "--token=secret-four",
          "--keep",
          "value",
        ],
      },
    },
    "other",
  ).subject;
  expect(subject).toContain(
    '"--password", "[redacted]", "--token=[redacted]", "--keep", "value"',
  );
  expect(subject).not.toContain("secret-");
});

test("long commands are marked as truncated within the JSON byte budget", () => {
  const action = permissionAction({
    toolCallId: "exec",
    kind: "execute",
    rawInput: { command: 'π"\\'.repeat(3000), cwd: "/repo" },
  });
  expect(action).toMatchObject({
    command: expect.stringMatching(/^π.* \[truncated\]$/u),
    cwd: "/repo",
    truncated: true,
  });
  expect(Buffer.byteLength(JSON.stringify(action))).toBeLessThanOrEqual(2048);
});

test("edit action exposes only bounded paths from Claude input and Codex locations", () => {
  const call = {
    toolCallId: "toolu_fixture",
    kind: "edit",
    title: "Write new.txt",
    rawInput: { file_path: "/repo/new.txt", content: "private contents" },
    content: [
      {
        type: "diff",
        path: "/repo/new.txt",
        oldText: null,
        newText: "private contents",
      },
    ],
  } as const;
  expect(permissionAction({ ...call, content: [...call.content] })).toEqual({
    paths: ["/repo/new.txt"],
  });
  expect(
    permissionAction({
      toolCallId: "patch",
      kind: "edit",
      title: "Apply patch",
      locations: [{ path: "/one" }, { path: "/two" }, { path: "/one" }],
    }),
  ).toEqual({ paths: ["/one", "/two"] });
  const action = permissionAction({
    toolCallId: "patch",
    kind: "edit",
    locations: Array.from({ length: 10 }, (_, index) => ({
      path: `/${index}\x1b${"😀".repeat(1000)}`,
    })),
  });
  expect(action).toMatchObject({
    paths: Array.from({ length: 8 }, (_, index) =>
      expect.stringMatching(
        new RegExp(`^/${index}\\\\u\\{1b\\}😀+ \\[truncated\\]$`, "u"),
      ),
    ),
    pathsOmitted: true,
  });
  expect(Buffer.byteLength(JSON.stringify(action))).toBeLessThanOrEqual(2048);
});

test("journal command redaction respects quoted and array arguments and never uses previews", () => {
  for (const command of [
    'tool --token "two words" --api-key=secret',
    ["tool", "--token", "two words", "--api-key=secret"],
    "tool --token two\\ words --api-key=secret",
  ]) {
    const subject = journalSubject(
      {
        toolCallId: "id",
        title: "unsafe",
        rawInput: { command, cwd: "/repo", extra: "private" },
      },
      "execute",
      "Bash",
    );
    expect(subject.title).toBe(
      Array.isArray(command)
        ? "tool --token '[redacted]' '--api-key=[redacted]'"
        : "tool --token [redacted] --api-key=[redacted]",
    );
    expect(subject.description).toBe(
      `Command: ${subject.title}\nDirectory: /repo`,
    );
  }
  expect(
    journalSubject(
      {
        toolCallId: "id",
        rawInput: {
          command: "tool --token \\\n   private-value",
        },
      },
      "execute",
      "Bash",
    ).title,
  ).not.toContain("private-value");
  for (const [kind, input] of [
    ["execute", { command: 'tool --token "unclosed' }],
    ["execute", { command: "tool --token $(read private argument)" }],
    ["fetch", { url: "private", body: "private" }],
  ] as const)
    expect(
      journalSubject(
        { toolCallId: "id", title: "unsafe", rawInput: input },
        kind,
        "Fallback",
      ),
    ).toEqual({ title: "Fallback", titled: false, description: "Fallback" });
  const path = journalSubject(
    {
      toolCallId: "id",
      locations: [{ path: "second" }],
      rawInput: { file_path: "first\nfile" },
    },
    "edit",
    "Edit",
  );
  expect(path).toEqual({
    title: "first\\u{a}file",
    titled: true,
    description: "Paths: first\\u{a}file, second",
  });
});

test("journal subject reports whether a command or path supplied the title", () => {
  // A command can equal the tool name and still name the call.
  expect(
    journalSubject(
      { toolCallId: "id", rawInput: { command: "Bash" } },
      "execute",
      "Bash",
    ),
  ).toMatchObject({ title: "Bash", titled: true });
  // A bounded long fallback differs from the raw fallback but names no input.
  const name = `T${"x".repeat(126)}`;
  const long = journalSubject(
    { toolCallId: "id", rawInput: {} },
    "execute",
    name,
  );
  expect(long.title).not.toBe(name);
  expect(long.titled).toBe(false);
});

test("permissionRequest omits missing and non-string tool-call ids", () => {
  for (const toolCall of [undefined, {}, { toolCallId: 7 }]) {
    const event = permissionRequest(
      { sessionId: "s", toolCall, options: [] } as unknown as Parameters<
        typeof permissionRequest
      >[0],
      {},
    );
    expect(event).not.toHaveProperty("toolCallId");
  }
});

test("an interrupt owns reserved requests until it answers them as cancelled", async () => {
  let now = 0;
  const broker = new CallerPermissions(50);
  const controller = new AbortController();
  const decided: string[] = [];
  const observer = {
    admitted() {},
    decided(by: string) {
      decided.push(by);
      now++;
    },
  };
  const pending = broker.request(
    presentation,
    [option],
    controller.signal,
    undefined,
    "reserved",
    observer,
  );
  expect(broker.reserve()).toEqual(["reserved"]);
  // Abort, expiry, caller answers and shutdown leave a reserved entry alone.
  controller.abort();
  await Bun.sleep(80);
  expect(
    broker.handle({ action: "select", requestId: "reserved", optionId: "yes" }),
  ).toEqual({ error: "stale" });
  broker.close();
  expect(broker.handle({ action: "list" })).toEqual({ requests: [] });
  expect(decided).toEqual([]);
  broker.cancelReserved(["reserved"]);
  broker.cancelReserved(["reserved"]);
  expect(await pending).toBeUndefined();
  expect(decided).toEqual(["interrupt"]);
  expect(now).toBe(1);
  expect(broker.isStale("reserved")).toBe(true);
  expect(broker.handle({ action: "cancel", requestId: "reserved" })).toEqual({
    error: "stale",
  });
  expect(broker.handle({ action: "cancel", requestId: "other" })).toEqual({
    error: "unknown_request",
  });
  expect(
    permissionDecision(
      permissionRequest(
        { sessionId: "s", toolCall: { toolCallId: "tool" }, options: [option] },
        {},
      ),
      "interrupt",
    ),
  ).toMatchObject({
    outcome: "cancelled",
    decidedBy: "interrupt",
  });
});

test("the broker stays open for the next turn after an interrupt", async () => {
  const broker = new CallerPermissions();
  const first = broker.request(
    presentation,
    [option],
    new AbortController().signal,
    undefined,
    "first",
  );
  broker.cancelReserved(broker.reserve());
  expect(await first).toBeUndefined();
  const second = broker.request(
    presentation,
    [option],
    new AbortController().signal,
    undefined,
    "second",
  );
  expect(broker.handle({ action: "list" })?.requests).toMatchObject([
    { requestId: "second" },
  ]);
  expect(
    broker.handle({ action: "select", requestId: "second", optionId: "yes" }),
  ).toEqual({ accepted: true });
  expect(await second).toBe("yes");
});
