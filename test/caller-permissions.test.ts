import { expect, test } from "bun:test";
import { CallerPermissions } from "../src/caller-permissions.ts";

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
