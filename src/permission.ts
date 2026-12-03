import type { ToolCallUpdate, ToolKind } from "@agentclientprotocol/sdk";

export type PermissionMode = "deny" | "caller";

export const permissionModeOptions = {
  "permission-mode": { type: "string", multiple: true },
} as const;

export function parsePermissionMode(
  modes?: string[],
): PermissionMode | undefined {
  if (modes === undefined) return undefined;
  const [mode] = modes;
  if (modes.length !== 1 || (mode !== "deny" && mode !== "caller"))
    throw new Error("Specify --permission-mode once with caller or deny.");
  return mode;
}

type ToolSummary = { toolKind?: ToolKind; toolTitle?: string };
export type DispatchFailure =
  | ({
      code: "permission_required" | "permission_rejected";
      acpErrorCode?: number;
    } & ToolSummary)
  | { code: "mode_unavailable" | "mode_unconfirmed"; acpErrorCode?: number };

export class ModeError extends Error {
  readonly failure: DispatchFailure;
  constructor(
    code: "mode_unavailable" | "mode_unconfirmed",
    acpErrorCode?: number,
  ) {
    super(
      code === "mode_unavailable"
        ? "Claude does not advertise the acceptEdits mode."
        : "Claude did not confirm the acceptEdits mode.",
    );
    this.failure = {
      code,
      acpErrorCode: Number.isSafeInteger(acpErrorCode)
        ? acpErrorCode
        : undefined,
    };
  }
}

const kinds = new Set<ToolKind>([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

// ACP titles are free text and can contain entire shell commands, paths or
// file contents. Keep only a recognized action at the start of the title.
const action =
  /^(apply patch|run command|read file|write file|edit file|approve plan|load skill|web search|terminal|bash|read|write|edit|multiedit|notebookedit|delete|move|search|execute|run|fetch|glob|grep|webfetch|websearch|think)(?=$|[\s:(])/i;

function summarize(call: ToolCallUpdate, previous?: ToolSummary): ToolSummary {
  const summary = { ...previous };
  if (call.kind != null)
    summary.toolKind = kinds.has(call.kind) ? call.kind : undefined;
  if (call.title != null)
    summary.toolTitle =
      typeof call.title === "string"
        ? action.exec(call.title.trimStart())?.[0]
        : undefined;
  return summary;
}

export class PermissionTools {
  private calls = new Map<string, ToolSummary>();

  private key(sessionId: string, call: ToolCallUpdate) {
    if (
      typeof sessionId === "string" &&
      sessionId.length <= 256 &&
      typeof call.toolCallId === "string" &&
      call.toolCallId.length <= 256
    )
      return JSON.stringify([sessionId, call.toolCallId]);
  }

  update(sessionId: string, call: ToolCallUpdate) {
    const key = this.key(sessionId, call);
    if (!key) return;
    const summary = summarize(call, this.calls.get(key));
    this.calls.delete(key);
    if (this.calls.size >= 128) {
      const oldest = this.calls.keys().next();
      if (!oldest.done) this.calls.delete(oldest.value);
    }
    this.calls.set(key, summary);
  }

  denied(sessionId: string, call: ToolCallUpdate): ToolSummary {
    const key = this.key(sessionId, call);
    return summarize(call, key ? this.calls.get(key) : undefined);
  }

  clear() {
    this.calls.clear();
  }
}
