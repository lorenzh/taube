import { expect, test } from "bun:test";
import type { ToolCallUpdate } from "@agentclientprotocol/sdk";
import { PermissionTools, parseAllowances } from "../src/permission.ts";

const call = { toolCallId: "call" };
const meta = (toolName: unknown) => ({ claudeCode: { toolName } });

test("permission names use the request name before Claude metadata and cached names", () => {
  const tools = new PermissionTools();
  tools.update("session", { ...call, name: "Earlier" });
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
    expect(tools.update("session", { ...call, name: valid }).toolName).toBe(
      valid,
    );
    const fields =
      typeof invalid === "string"
        ? { name: invalid, _meta: meta("Fallback") }
        : { _meta: meta(invalid) };
    expect(tools.denied("session", { ...call, ...fields })).toEqual({});
    expect(tools.update("session", call).toolName).toBeNull();
    expect(tools.denied("session", call)).toEqual({});
  }
});

test("a call without a name never borrows one from a title, session or other call", () => {
  const tools = new PermissionTools();
  tools.update("other", { ...call, name: "Edit" });
  tools.update("session", { toolCallId: "other", name: "Write" });
  const unnamed = { ...call, title: "Bash", name: null };
  expect(tools.update("session", unnamed).toolName).toBeUndefined();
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
    tools.update("session", call);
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
