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

test("errorMessage returns the string message of a plain object", () => {
  expect(errorMessage({ message: "rejected" })).toBe("rejected");
  expect(errorMessage({ message: "rejected", code: -32000 })).toBe("rejected");
});

test("errorMessage stringifies an object without a string message", () => {
  expect(errorMessage({ message: 5 })).toBe("[object Object]");
  expect(errorMessage({})).toBe("[object Object]");
  expect(errorMessage(null)).toBe("null");
  expect(errorMessage(["a"])).toBe("a");
});
