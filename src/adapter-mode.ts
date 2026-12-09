import type { SessionLauncher } from "./contract.ts";

/** Static mapping eligibility, shared by dispatch and workflow validation. */
export function mappedAdapter(
  registryId: string | undefined,
  source: SessionLauncher["source"] | undefined,
) {
  if (source !== "registry-install" && source !== "managed") return;
  if (registryId === "claude-acp" || registryId === "codex-acp")
    return registryId;
}

export function editModeId(
  adapter: ReturnType<typeof mappedAdapter>,
  on: boolean,
) {
  if (adapter === "codex-acp") return on ? "workspace-write" : "read-only";
  if (on) return "acceptEdits";
  if (adapter === "claude-acp") return "default";
}
