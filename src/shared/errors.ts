/**
 * The message of a caught value: `Error.message` for an error, the value as a
 * string otherwise. Use it instead of repeating the `instanceof Error` check.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
