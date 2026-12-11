/**
 * Whether a value is a plain record: a non-null object that is not an array.
 * Use it to narrow parsed JSON and other `unknown` input before reading keys.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
