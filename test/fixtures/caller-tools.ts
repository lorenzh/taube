// The caller-tool availability a dispatch reports when the route registers no
// tool. Tests of ordinary dispatch assert this block so that a change of the
// advertised set or of a reason code shows up in their exact output shape.
import type { CallerTool, CallerToolAvailability } from "../../src/contract.ts";

export function unavailableCallerTools(reason: string): CallerToolAvailability {
  const names: CallerTool[] = ["ask_caller", "progress", "brief"];
  return Object.fromEntries(
    names.map((name) => [name, { state: "unavailable", reason }]),
  ) as CallerToolAvailability;
}
