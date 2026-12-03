import { expect, test } from "bun:test";
import { CallerPermissions, shellAction } from "../src/caller-permissions.ts";

const option = {
  kind: "allow_once",
  optionId: "yes",
  name: "ignored",
} as const;
test("unanswered permission expires and rejects late selection", async () => {
  const broker = new CallerPermissions(10);
  const pending = broker.request({}, [option], new AbortController().signal);
  const [entry] = broker.handle({ action: "list" })?.requests ?? [];
  expect(entry).toBeDefined();
  expect(await pending).toBeUndefined();
  expect(
    broker.handle({
      action: "select",
      requestId: entry.requestId,
      optionId: "yes",
    }),
  ).toBeUndefined();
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
      await broker.request({}, options, controller.signal),
    ).toBeUndefined();
  }
  const pending = broker.request({}, [option], controller.signal);
  controller.abort();
  expect(await pending).toBeUndefined();
  expect(broker.handle({ action: "list" })).toEqual({ requests: [] });
});

test("only the scoped action listing includes the exact command and directory", async () => {
  const broker = new CallerPermissions();
  const action = { command: "git push origin fixture", cwd: "/repo" };
  const pending = broker.request(
    { toolKind: "execute" },
    [option],
    new AbortController().signal,
    action,
  );
  const [entry] = broker.handle({ action: "list" })?.requests ?? [];
  expect(entry).not.toHaveProperty("action");
  expect(broker.handle({ action: "list-actions" })).toEqual({
    requests: [{ ...entry, action }],
  });
  broker.close();
  expect(await pending).toBeUndefined();
  expect(broker.handle({ action: "list-actions" })).toEqual({ requests: [] });
});

test("shell policy requires the complete structured request", () => {
  const action = { command: "gh pr create --draft", cwd: "/repo" };
  const call = {
    toolCallId: "exec",
    kind: "execute",
    title: "Read",
    rawInput: action,
  } as const;
  expect(shellAction(call)).toEqual(action);
  for (const rawInput of [
    {},
    { command: action.command },
    { ...action, cwd: "relative" },
    { ...action, env: {} },
    { ...action, url: "https://example.invalid" },
    { ...action, additionalPermissions: {} },
    { ...action, command: "line\nline" },
    { ...action, command: "x".repeat(3000) },
  ])
    expect(shellAction({ ...call, rawInput })).toBeUndefined();
  expect(shellAction({ ...call, kind: "read" })).toBeUndefined();
  expect(
    shellAction({
      ...call,
      content: [
        { type: "content", content: { type: "text", text: "more access" } },
      ],
    }),
  ).toBeUndefined();
});
