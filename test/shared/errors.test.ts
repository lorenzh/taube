import { expect, test } from "bun:test";
import { errorMessage } from "../../src/shared/errors.ts";

test("errorMessage returns the message of an error", () => {
  expect(errorMessage(new Error("boom"))).toBe("boom");
});

test("errorMessage turns any other value into a string", () => {
  expect(errorMessage("plain")).toBe("plain");
  expect(errorMessage(42)).toBe("42");
  expect(errorMessage(undefined)).toBe("undefined");
});
