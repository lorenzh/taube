import type { ToolCallUpdate, ToolKind } from "@agentclientprotocol/sdk";
import {
  allowanceCommand,
  type PermissionPresentation,
  permissionPresentation,
} from "./caller-permissions.ts";
import type { PermissionMode, ToolSummary } from "./contract.ts";
import { DispatchError } from "./dispatch-error.ts";
import { maxToolsPerScope, validToolCallId } from "./tool-limits.ts";

export const permissionModeOptions = {
  "accept-edits": { type: "boolean" },
  "no-accept-edits": { type: "boolean" },
  "no-allow": { type: "boolean" },
  allow: { type: "string", multiple: true },
  "permission-mode": { type: "string", multiple: true },
} as const;

// The flags that request an advertised session mode. `--mode` is the
// deprecated alias of `--session-mode`; the caller warns when it is used.
export type SessionModeFlags = { mode?: string; "session-mode"?: string };

export function sessionModeFlag(flags: SessionModeFlags) {
  return flags["session-mode"] ?? flags.mode;
}

export function parseSessionMode(flags: SessionModeFlags) {
  const legacy = flags.mode;
  const current = flags["session-mode"];
  if (legacy !== undefined && current !== undefined && legacy !== current)
    throw new Error(
      "--mode and --session-mode must name the same session mode. Use --session-mode.",
    );
  return { sessionMode: current ?? legacy, legacy: legacy !== undefined };
}

export function parseEditMode(
  flags: {
    "accept-edits"?: boolean;
    "no-accept-edits"?: boolean;
  } & SessionModeFlags,
) {
  if (flags["accept-edits"] && flags["no-accept-edits"])
    throw new Error(
      "--accept-edits cannot be combined with --no-accept-edits.",
    );
  const value = flags["no-accept-edits"] ? false : flags["accept-edits"];
  if (value !== undefined && sessionModeFlag(flags) !== undefined)
    throw new Error(
      `--${flags["session-mode"] !== undefined ? "session-mode" : "mode"} cannot be combined with an accept-edits flag.`,
    );
  return value;
}

export function parsePermissionMode(
  modes?: string[],
): PermissionMode | undefined {
  if (modes === undefined) return undefined;
  const [mode] = modes;
  if (modes.length !== 1 || (mode !== "deny" && mode !== "caller"))
    throw new Error("Specify --permission-mode once with caller or deny.");
  return mode;
}

export class ModeError extends DispatchError {
  constructor(
    code: "mode_unavailable" | "mode_unconfirmed",
    acpErrorCode?: number,
    mode = "acceptEdits",
  ) {
    super(
      code === "mode_unavailable"
        ? `The adapter does not advertise the ${mode} mode.`
        : `The adapter did not confirm the ${mode} mode.`,
      {
        code,
        acpErrorCode: Number.isSafeInteger(acpErrorCode)
          ? acpErrorCode
          : undefined,
      },
    );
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

export function parseAllowances(values?: string[], reset = false) {
  if (reset) {
    if (values) throw new Error("--allow cannot be combined with --no-allow.");
    return [];
  }
  for (const spec of values ?? [])
    if (
      !kinds.has(spec as ToolKind) &&
      !(spec.startsWith("execute:") && spec.length > "execute:".length)
    )
      throw new Error("--allow expects an ACP tool kind or execute:PATTERN.");
  return values;
}

// Match literal segments in order. Only '*' is special.
function matchesGlob(command: string, pattern: string) {
  const [prefix, ...parts] = pattern.split("*");
  if (!parts.length) return command === prefix;
  const suffix = parts.pop() ?? "";
  if (!command.startsWith(prefix) || !command.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (const part of parts) {
    const index = command.indexOf(part, offset);
    if (index < 0) return false;
    offset = index + part.length;
  }
  return offset <= command.length - suffix.length;
}

// ACP titles are free text and can contain entire shell commands, paths or
// file contents. Keep only a recognized action at the start of the title.
const action =
  /^(apply patch|run command|read file|write file|edit file|approve plan|load skill|web search|terminal|bash|read|write|edit|multiedit|notebookedit|delete|move|search|execute|run|fetch|glob|grep|webfetch|websearch|think)(?=$|[\s:(])/i;

export function summarize(
  call: ToolCallUpdate,
  previous?: ToolSummary,
): ToolSummary {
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

// undefined means no name was supplied; null remembers an invalid name
// without retaining the adapter's untrusted text.
export function toolName(call: ToolCallUpdate, previous?: string | null) {
  const meta = call._meta?.claudeCode;
  const name =
    call.name ??
    (meta && typeof meta === "object" && "toolName" in meta
      ? meta.toolName
      : undefined);
  if (name == null) return previous;
  return typeof name === "string" &&
    /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(name)
    ? name
    : null;
}

type ToolIdentity = { toolKind?: ToolKind; shellName?: "Bash" | null };
export class PermissionTools {
  private calls = new Map<
    string,
    {
      summary: ToolSummary;
      toolName?: string | null;
      presentation?: PermissionPresentation;
    }
  >();

  private readonly capturePresentation: boolean;

  // An untracked call may ask again without its name. Once full, keep admission
  // closed so that such a request cannot acquire a fresh, unnamed identity.
  private saturated = false;
  private readonly identities?: Map<string, ToolIdentity>;

  constructor(capturePresentation = false, trackAllowances = false) {
    if (trackAllowances) this.identities = new Map();
    this.capturePresentation = capturePresentation;
  }

  private key(sessionId: string, call: ToolCallUpdate) {
    if (
      typeof sessionId === "string" &&
      sessionId.length <= 256 &&
      validToolCallId(call.toolCallId)
    )
      return JSON.stringify([sessionId, call.toolCallId]);
  }

  update(sessionId: string, call: ToolCallUpdate, admitIdentity: boolean) {
    const key = this.key(sessionId, call);
    const previous = key ? this.calls.get(key) : undefined;
    const identity = key ? this.identities?.get(key) : undefined;
    const summary = summarize(
      call,
      previous?.summary ?? (identity && { toolKind: identity.toolKind }),
    );
    const presentation = !this.capturePresentation
      ? undefined
      : permissionPresentation(
          call,
          summary.toolKind ?? "other",
          previous?.presentation,
        );
    const tracked = {
      summary,
      presentation,
      toolName: toolName(call, previous?.toolName),
    };
    if (!key) return tracked;
    if (call.status === "completed" || call.status === "failed") {
      this.identities?.delete(key);
      this.calls.delete(key);
      return tracked;
    }
    if (!admitIdentity && !previous && !identity) return tracked;
    this.updateIdentity(key, call, summary, identity, admitIdentity);
    this.calls.delete(key);
    if (this.calls.size >= 128) {
      const oldest = this.calls.keys().next();
      if (!oldest.done) this.calls.delete(oldest.value);
    }
    this.calls.set(key, tracked);
    return tracked;
  }
  private updateIdentity(
    key: string,
    call: ToolCallUpdate,
    summary: ToolSummary,
    identity: ToolIdentity | undefined,
    admitIdentity: boolean,
  ) {
    if (this.identities && (identity || (admitIdentity && !this.saturated))) {
      if (!identity && this.identities.size >= maxToolsPerScope) {
        this.saturated = true;
      } else {
        const name = toolName(call, identity?.shellName);
        this.identities.set(key, {
          toolKind: summary.toolKind,
          shellName:
            identity?.shellName === null ||
            (name !== undefined && name !== "Bash")
              ? null
              : name,
        });
      }
    }
  }

  denied(sessionId: string, call: ToolCallUpdate): ToolSummary {
    const { summary, toolName } = this.update(sessionId, call, true);
    return typeof toolName === "string" ? { ...summary, toolName } : summary;
  }

  describe(sessionId: string, call: ToolCallUpdate, kind: ToolKind) {
    const key = this.key(sessionId, call);
    return permissionPresentation(
      call,
      kind,
      key ? this.calls.get(key)?.presentation : undefined,
    );
  }

  matchingAllowance(
    specs: string[],
    sessionId: string,
    call: ToolCallUpdate,
    kind: ToolKind | undefined,
    claude: boolean,
    cwd: string,
  ) {
    const key = this.key(sessionId, call);
    const identity = key ? this.identities?.get(key) : undefined;
    const command =
      identity && kind === "execute" && (!claude || identity.shellName !== null)
        ? allowanceCommand(call, claude, cwd)
        : undefined;
    return specs.find(
      (spec) =>
        spec === kind ||
        (command !== undefined &&
          spec.startsWith("execute:") &&
          matchesGlob(command, spec.slice("execute:".length))),
    );
  }

  clear() {
    this.calls.clear();
  }
}
