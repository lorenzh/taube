import { expect, test } from "bun:test";
import { changedContextWindow } from "../../src/sessions/context-window.ts";

const context = { used: 0, size: 128 };
const previous = { used: 1, size: 128, cost: { amount: 2, currency: "USD" } };

test("valid cumulative costs replace earlier reports and preserve the adapter's unit", () => {
  for (const currency of ["a", "UsD", "点 ２._-Cr", "𐐀".repeat(16)]) {
    const cost = { amount: 0.125, currency };
    expect(
      changedContextWindow(previous, {
        ...context,
        cost: { ...cost, extra: true },
      }),
    ).toEqual({ ...context, cost });
  }
});

test("missing and invalid costs leave costless JSON unchanged or retain the last report", () => {
  for (const cost of [
    undefined,
    null,
    false,
    [],
    {},
    ...[-1, NaN, Infinity, -Infinity, "1", null].map((amount) => ({
      amount,
      currency: "USD",
    })),
    ...[
      "",
      " ",
      " USD",
      "USD ",
      "A\tB",
      "A\n",
      "$",
      "a/b",
      "💰",
      "a".repeat(17),
      1,
    ].map((currency) => ({ amount: 1, currency })),
  ]) {
    const report = { ...context, cost };
    const first = changedContextWindow(undefined, report);
    expect(first).not.toHaveProperty("cost");
    expect(JSON.stringify(first)).toBe('{"used":0,"size":128}');
    expect(changedContextWindow(previous, report)).toEqual({
      ...context,
      cost: previous.cost,
    });
  }
});

test("invalid context drops the entire update even with a valid new cost", () => {
  const cost = { amount: 0, currency: "credits" };
  for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const update of [
      { used: value, size: 128 },
      { used: 0, size: value },
    ])
      expect(
        changedContextWindow(previous, { ...update, cost }),
      ).toBeUndefined();
  }
  expect(
    changedContextWindow(previous, { used: 0, size: 0, cost }),
  ).toBeUndefined();
});
