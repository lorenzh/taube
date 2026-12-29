// Reads protocol-1 discovery, including receivers without optional adapter extensions.
import type { Info } from "../host-status.ts";
import { isRecord } from "../shared/record.ts";

function slotCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validSlots(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.limit === null || slotCount(value.limit)) &&
    (value.free === null || slotCount(value.free)) &&
    slotCount(value.used)
  );
}

export function parseHostInfo(raw: string): Info {
  const info: unknown = JSON.parse(raw);
  if (
    !isRecord(info) ||
    typeof info.protocolVersion !== "number" ||
    (info.taubeVersion != null && typeof info.taubeVersion !== "string")
  )
    throw new Error("Invalid host info");
  if (info.protocolVersion === 1) {
    const status = info.status;
    if (
      !isRecord(status) ||
      !validSlots(status.slots) ||
      !isRecord(status.targetSlots) ||
      !Object.values(status.targetSlots).every(validSlots) ||
      !isRecord(status.targetPools) ||
      !Object.values(status.targetPools).every(
        (pool) => typeof pool === "string",
      ) ||
      !Array.isArray(status.adapters) ||
      !status.adapters.every(
        (adapter) => isRecord(adapter) && typeof adapter.id === "string",
      )
    )
      throw new Error("Invalid host info status");
  }
  return info as Info;
}
