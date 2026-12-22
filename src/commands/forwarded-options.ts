// Schemas shared by local dispatch and surfaces commands and remote preflight.
import { callerOptions } from "../caller.ts";

export const surfacesOptions = {
  "all-hosts": { type: "boolean" },
  models: { type: "boolean" },
  full: { type: "boolean" },
  registry: { type: "boolean" },
  caller: { type: "boolean" },
  cwd: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export function dispatchOptions(
  permissionModeOptions: typeof import("../permission.ts").permissionModeOptions,
) {
  return {
    ...callerOptions,
    "installed-only": { type: "boolean" },
    "allow-project-launcher": { type: "boolean" },
    "no-project-launcher": { type: "boolean" },
    setup: { type: "string" },
    "mcp-server": { type: "string", multiple: true },
    target: { type: "string", multiple: true },
    group: { type: "string" },
    "result-dir": { type: "string" },
    "shared-cwd": { type: "boolean" },
    worktree: { type: "string" },
    "queue-timeout-ms": { type: "string" },
    "question-deadline": { type: "string" },
    "require-caller-tool": { type: "string", multiple: true },
    "require-tool": { type: "string", multiple: true },
    "worktree-base": { type: "string" },
    session: { type: "string" },
    alias: { type: "string" },
    cwd: { type: "string" },
    dispatcher: { type: "string" },
    "result-file": { type: "string" },
    detach: { type: "boolean" },
    "request-id": { type: "string" },
    prompt: { type: "string" },
    "prompt-file": { type: "string" },
    output: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    ...permissionModeOptions,
    "session-mode": { type: "string" },
    mode: { type: "string" },
    help: { type: "boolean", short: "h" },
  } as const;
}
