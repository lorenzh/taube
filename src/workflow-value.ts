export type Boundary =
  | "when"
  | "until"
  | "spread"
  | "placeholder"
  | "workflow"
  | "transform"
  | "state.init"
  | "state.next"
  | "output";
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export const valueBytes = 1048576;
export const spreadBytes = 8388608;

function invalid(): never {
  throw Error("Expression produced a non-JSON value.");
}

function dataValue(parent: object, key: string) {
  const descriptor = Object.getOwnPropertyDescriptor(parent, key);
  if (!descriptor || !("value" in descriptor)) invalid();
  return descriptor.value;
}

// Check before JSON.stringify can invoke toJSON, omit properties, or convert
// non-finite numbers to null. JSONata sequences carry internal array metadata.
function check(value: unknown, ancestors: Set<object>): void {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    Number.isFinite(value)
  )
    return;
  if (typeof value !== "object" || ancestors.has(value)) invalid();
  ancestors.add(value);
  if (Array.isArray(value)) {
    checkArray(value, ancestors);
  } else {
    checkRecord(value, ancestors);
  }
  ancestors.delete(value);
}

const sequenceFlags = new Set([
  "cons",
  "sequence",
  "keepSingleton",
  "outerWrapper",
  "tupleStream",
]);
function checkArray(value: unknown[], ancestors: Set<object>) {
  if (Object.getPrototypeOf(value) !== Array.prototype) invalid();
  let items = 0;
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    if (typeof key !== "string") invalid();
    const item = dataValue(value, key);
    if (sequenceFlags.has(key) && item === true) continue;
    if (String(items) !== key) invalid();
    check(item, ancestors);
    items++;
  }
  if (items !== value.length) invalid();
}

function checkRecord(value: object, ancestors: Set<object>) {
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) invalid();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") invalid();
    // JSONata functions contain callable members. The marker names alone are
    // valid JSON keys, so inspect their values just like any other property.
    check(dataValue(value, key), ancestors);
  }
}

export function asJson(value: unknown): Json {
  check(value, new Set());
  return value as Json;
}

export class ValueSizeError extends Error {
  limit: number;
  constructor(limit: number) {
    super(`Expression result exceeds ${limit} serialized bytes.`);
    this.limit = limit;
  }
}

export function serialized(value: Json, limit: number) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > limit) throw new ValueSizeError(limit);
  return text;
}
