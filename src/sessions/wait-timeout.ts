// Timeouts apply consistently across session and exact-turn waits.
export function parseWaitTimeout(timeout?: string) {
  const timeoutMs = timeout === undefined ? undefined : Number(timeout);
  if (
    timeoutMs !== undefined &&
    (!/^\d+$/.test(timeout ?? "") || timeoutMs < 1 || timeoutMs > 2_147_483_647)
  )
    throw new Error(
      "--timeout-ms must be a positive integer up to 2147483647.",
    );

  return timeoutMs;
}
