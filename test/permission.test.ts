import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallUpdate } from "@agentclientprotocol/sdk";
import { PermissionTools, parseAllowances } from "../src/permission.ts";

const call = { toolCallId: "call" };
const meta = (toolName: unknown) => ({ claudeCode: { toolName } });

test("permission names use the request name before Claude metadata and cached names", () => {
  const tools = new PermissionTools();
  tools.update("session", { ...call, name: "Earlier" }, true);
  expect(
    tools.denied("session", { ...call, _meta: meta("mcp.tool:read-1") }),
  ).toEqual({ toolName: "mcp.tool:read-1" });
  expect(
    tools.denied("session", { ...call, name: "Bash", _meta: meta("Other") }),
  ).toEqual({ toolName: "Bash" });
  expect(tools.denied("session", call)).toEqual({ toolName: "Bash" });
});

test("invalid names stay supplied but never appear in a failure", () => {
  const tools = new PermissionTools();
  const valid = "A".repeat(128);
  for (const invalid of [
    "",
    "A".repeat(129),
    "1abc",
    "echo secret",
    "Bash\n",
    42,
  ]) {
    expect(
      tools.update("session", { ...call, name: valid }, true).toolName,
    ).toBe(valid);
    const fields =
      typeof invalid === "string"
        ? { name: invalid, _meta: meta("Fallback") }
        : { _meta: meta(invalid) };
    expect(tools.denied("session", { ...call, ...fields })).toEqual({});
    expect(tools.update("session", call, true).toolName).toBeNull();
    expect(tools.denied("session", call)).toEqual({});
  }
});

test("a call without a name never borrows one from a title, session or other call", () => {
  const tools = new PermissionTools();
  tools.update("other", { ...call, name: "Edit" }, true);
  tools.update("session", { toolCallId: "other", name: "Write" }, true);
  const unnamed = { ...call, title: "Bash", name: null };
  expect(tools.update("session", unnamed, true).toolName).toBeUndefined();
  expect(tools.denied("session", unnamed)).toEqual({ toolTitle: "Bash" });
});

test("command allowances validate command shape, cwd, content and whole glob", () => {
  const cwd = process.cwd();
  const matches = (
    rawInput: object,
    claude = false,
    glob = "node --test*",
    content?: ToolCallUpdate["content"],
  ) => {
    const call = {
      toolCallId: "test",
      rawInput,
      kind: "execute" as const,
      content,
    };
    const tools = new PermissionTools(false, true);
    tools.update("session", call, true);
    return (
      tools.matchingAllowance(
        [`execute:${glob}`],
        "session",
        call,
        call.kind,
        claude,
        cwd,
      ) !== undefined
    );
  };
  expect(matches({ command: ["node", "--test"], cwd })).toBe(true);
  for (const command of [
    [],
    ["node", "--test x"],
    ["node", "--test", ""],
    ["node", "--test", 42],
    ["node", "--test", "x\u0000"],
    "prefix node --test",
    ...[";", "|", "&", "$()", "\n", "<", ">", "`", "(", ")"].map(
      (op) => `node --test${op}x`,
    ),
  ])
    expect(matches({ command, cwd })).toBe(false);
  expect(matches({ command: "node --testX", cwd }, false, "node --test")).toBe(
    false,
  );
  expect(matches({ command: "a.b[c]", cwd }, false, "a.*[c]")).toBe(true);
  expect(matches({ command: "aaa", cwd }, false, "aa*aa")).toBe(false);
  for (const dir of ["..", `${cwd}/..`, `${cwd}-sibling`, null])
    expect(matches({ command: "node --test", cwd: dir }, true)).toBe(false);
  expect(matches({ command: "node --test" })).toBe(false);
  const input = {
    command: "node --test",
    timeout: 123,
    description: "Run tests",
  };
  const content = [
    {
      type: "content" as const,
      content: { type: "text" as const, text: "Run tests" },
    },
  ];
  expect(matches(input, true, "*", content)).toBe(true);
  expect(matches({ ...input, description: "other" }, true, "*", content)).toBe(
    false,
  );
  for (const key of [
    "run_in_background",
    "dangerouslyDisableSandbox",
    "unknown",
  ])
    expect(matches({ ...input, [key]: false }, true)).toBe(false);
  expect(matches({ ...input, cwd })).toBe(false);
});

test("allowance parser accepts ACP kinds and execute globs only", () => {
  expect(parseAllowances(["switch_mode", "execute:node --test*"])).toEqual([
    "switch_mode",
    "execute:node --test*",
  ]);
  for (const value of ["", "Bash", "execute:", "read:file"])
    expect(() => parseAllowances([value])).toThrow("--allow");
});

const executeCall = { kind: "execute" as const, rawInput: { command: "pwd" } };

function allowance(
  tools: PermissionTools,
  call: ToolCallUpdate,
  specs = ["execute:*"],
) {
  const { toolKind } = tools.denied("session", call);
  return tools.matchingAllowance(
    specs,
    "session",
    call,
    toolKind,
    true,
    process.cwd(),
  );
}

function fillIdentities(tools: PermissionTools) {
  for (let i = 0; i < 1000; i++)
    tools.update("session", { toolCallId: String(i) }, true);
}

test.each(["completed", "failed"] as const)(
  "%s retires identity and preview at capacity",
  (status) => {
    const tools = new PermissionTools(false, true);
    fillIdentities(tools);
    tools.update(
      "session",
      { toolCallId: "999", kind: "execute", name: "PowerShell" },
      false,
    );
    tools.update("session", { toolCallId: "unknown", status }, false);
    tools.update("session", { toolCallId: "999", status }, false);
    expect(tools.denied("session", { toolCallId: "999" })).toEqual({});
    expect(allowance(tools, { toolCallId: "999", ...executeCall })).toBe(
      "execute:*",
    );
  },
);

test("refused PowerShell stays untracked after a slot opens", () => {
  const tools = new PermissionTools(false, true);
  fillIdentities(tools);
  tools.update("session", { ...call, name: "PowerShell" }, true);
  tools.update("session", { toolCallId: "0", status: "completed" }, false);
  tools.clear();
  expect(
    allowance(tools, { ...call, ...executeCall }, ["execute:*", "execute"]),
  ).toBe("execute");
  expect(allowance(tools, { toolCallId: "1", ...executeCall })).toBe(
    "execute:*",
  );
  tools.update("session", { toolCallId: "1", name: "PowerShell" }, false);
  expect(allowance(tools, { toolCallId: "1", ...executeCall })).toBeUndefined();
});

test("2000 late updates leave all identity slots available", () => {
  const tools = new PermissionTools(false, true);
  for (let i = 0; i < 2000; i++) {
    const toolCallId = `finished-${i}`;
    tools.update("session", { toolCallId }, true);
    tools.update("session", { toolCallId, status: "completed" }, false);
    tools.update("session", { toolCallId }, false);
  }
  for (let i = 0; i < 1000; i++)
    expect(allowance(tools, { toolCallId: String(i), ...executeCall })).toBe(
      "execute:*",
    );
});

test("command patterns check resolved session and request directories", () => {
  const root = mkdtempSync(join(tmpdir(), "taube-allow-"));
  try {
    const session = join(root, "session");
    const alias = join(root, "alias");
    mkdirSync(join(session, "sub"), { recursive: true });
    symlinkSync(session, alias, "dir");
    symlinkSync(root, join(session, "escape"), "dir");
    const tools = new PermissionTools(false, true);
    for (const [cwd, expected] of [
      [realpathSync(join(session, "sub")), "execute:*"],
      [root, undefined],
      [join(session, "escape"), undefined],
      [join(session, "missing"), undefined],
    ] as const) {
      const request = {
        ...call,
        kind: "execute" as const,
        rawInput: { command: "pwd", cwd },
      };
      const { toolKind } = tools.denied("session", request);
      expect(
        tools.matchingAllowance(
          ["execute:*"],
          "session",
          request,
          toolKind,
          true,
          alias,
        ),
      ).toBe(expected);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["completed", "failed"] as const)(
  "a late update after %s describes only the journal event",
  (status) => {
    const tools = new PermissionTools(false, true);
    tools.update(
      "session",
      { ...call, kind: "execute", name: "PowerShell" },
      true,
    );
    tools.update("session", { ...call, status }, false);
    const late = tools.update("session", { ...call, kind: "execute" }, false);
    expect(late.summary.toolKind).toBe("execute");
    const request = { ...call, rawInput: executeCall.rawInput };
    expect(tools.denied("session", request).toolKind).toBeUndefined();
    expect(allowance(tools, request)).toBeUndefined();

    tools.update("session", { ...call, status }, false);
    tools.update("session", { ...call, name: "PowerShell" }, false);
    tools.update("session", { ...call, name: "Bash" }, true);
    tools.update(
      "session",
      { ...call, kind: "execute", title: "Active" },
      false,
    );
    expect(tools.denied("session", request)).toMatchObject({
      toolKind: "execute",
      toolName: "Bash",
      toolTitle: "Active",
    });
    expect(allowance(tools, request)).toBe("execute:*");
  },
);
