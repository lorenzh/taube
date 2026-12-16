// Reads protocol-1 discovery, including receivers without optional adapter extensions.
import type { Info } from "../host-status.ts";
import { isRecord } from "../shared/record.ts";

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
      !isRecord(status.slots) ||
      !isRecord(status.targetSlots) ||
      !isRecord(status.targetPools) ||
      !Array.isArray(status.adapters) ||
      !status.adapters.every(
        (adapter) => isRecord(adapter) && typeof adapter.id === "string",
      )
    )
      throw new Error("Invalid host info status");
  }
  return info as Info;
}
