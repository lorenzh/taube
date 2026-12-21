// Validate ACP usage updates and compare the values visible to session readers.
import type { ContextWindow, ReportedCost } from "../contract.ts";
import { isRecord } from "../shared/record.ts";

export type ContextUpdate = { used: number; size: number; cost?: unknown };

function reportedCost(value: unknown): ReportedCost | undefined {
  if (!isRecord(value)) return;
  const { amount, currency } = value;
  if (
    typeof amount === "number" &&
    Number.isFinite(amount) &&
    amount >= 0 &&
    typeof currency === "string" &&
    /^[\p{L}\p{N} ._-]{1,16}$/u.test(currency) &&
    !currency.startsWith(" ") &&
    !currency.endsWith(" ")
  )
    return { amount, currency };
}

export function sameContextWindow(
  before: ContextWindow | undefined,
  after: ContextWindow | undefined,
) {
  return (
    before?.used === after?.used &&
    before?.size === after?.size &&
    before?.cost?.amount === after?.cost?.amount &&
    before?.cost?.currency === after?.cost?.currency
  );
}

export function changedContextWindow(
  previous: ContextWindow | undefined,
  { used, size, cost }: ContextUpdate,
): ContextWindow | undefined {
  if (
    !Number.isSafeInteger(used) ||
    used < 0 ||
    !Number.isSafeInteger(size) ||
    size <= 0
  )
    return;
  const reported = reportedCost(cost) ?? previous?.cost;
  const next = { used, size, ...(reported && { cost: reported }) };
  if (!sameContextWindow(previous, next)) return next;
}
