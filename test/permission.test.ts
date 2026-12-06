import { expect, test } from "bun:test";
import { PermissionTools } from "../src/permission.ts";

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
