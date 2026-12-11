import { expect, test } from "bun:test";
import { isRecord } from "../../src/shared/record.ts";

test("isRecord accepts plain objects, also empty and null-prototype ones", () => {
  expect(isRecord({})).toBe(true);
  expect(isRecord({ a: 1 })).toBe(true);
  expect(isRecord(Object.create(null))).toBe(true);
});

test("isRecord rejects arrays, null and primitives", () => {
  expect(isRecord([])).toBe(false);
  expect(isRecord([{}])).toBe(false);
  expect(isRecord(null)).toBe(false);
  expect(isRecord(undefined)).toBe(false);
  expect(isRecord("text")).toBe(false);
  expect(isRecord(1)).toBe(false);
  expect(isRecord(() => ({}))).toBe(false);
});

test("isRecord accepts class instances and errors, as the copies did", () => {
  expect(isRecord(new Error("boom"))).toBe(true);
  expect(isRecord(new Map())).toBe(true);
});

test("isRecord narrows the value so its keys can be read", () => {
  const value: unknown = { name: "taube" };
  if (isRecord(value)) expect(value.name).toBe("taube");
  else throw new Error("expected a record");
});
