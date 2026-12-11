import { isRecord } from "./record.ts";

/**
 * The message of a caught value: `Error.message` for an error, the string
 * `message` of a plain object (for example a rejected JSON-RPC error), the
 * value as a string otherwise. Use it instead of repeating the
 * `instanceof Error` check.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}
