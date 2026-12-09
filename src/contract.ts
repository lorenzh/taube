// The wire format of `taube sessions watch` and `taube sessions turns`,
// published as `@losoft/taube/contract`.
//
// This module is public API. It must not import another module of `src/`, so
// that its emitted declarations stand alone. A change to an exported type is
// a change for every consumer of the two streams; see "Stream contract" in
// the CLI guide for the stability rule.
//
// A `Since` comment names the first release that wrote a field. An optional
// field without such a comment may also be absent in output of older releases.

/** Raised on every breaking change to a type in this module. */
export const contractVersion = 1;

/** Every value of `SessionRecord.status`, active statuses first. */
export const sessionStatuses = [
  "queued",
  "running",
  "completed",
  "failed",
  "interrupted",
] as const;

export type SessionStatus = (typeof sessionStatuses)[number];
export type FinishedStatus = Exclude<SessionStatus, "queued" | "running">;

/** Values of the Agent Client Protocol that pass through unchanged. */
export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";
export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";
export type PermissionOptionKind =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always";

// Session record

export type CallerIdentity = {
  host: string;
  conversationId: string;
};
export type ResolvedCaller = CallerIdentity & {
  source: "detected" | "provided";
};
export type UnknownCaller = {
  source: "unknown";
  host: null;
  conversationId: null;
};
export type Caller = ResolvedCaller | UnknownCaller;

export type Group = { id: string; index: number; label: string; size: number };

export type WorktreeChanges = {
  exists: boolean;
  commits: number | null;
  merged: boolean | null;
  files: number | null;
  added: number | null;
  removed: number | null;
  uncommitted: number | null;
};
export type Worktree = {
  path: string;
  branch: string;
  base: string;
  baseRef: string | null;
  dirtyAtStart: boolean;
  rootSessionId: string;
  changes: WorktreeChanges | null;
  changesSeq: number;
  changesError?: string;
};

export type PermissionMode = "deny" | "caller";

export type DefaultSource = "cli" | "target" | "defaults" | "builtin";
export type DispatchDefaults = {
  target: string | null;
  values: {
    permissionMode: PermissionMode;
    output: "text" | "json";
    allow: string[];
    model: string | null;
    effort: string | null;
    mode: string | null;
    interruptNote: boolean;
  };
  sources: {
    permissionMode: DefaultSource;
    output: DefaultSource;
    model: DefaultSource;
    effort: DefaultSource;
    mode: DefaultSource;
    interruptNote: DefaultSource;
    allow: DefaultSource[];
  };
};

export type InterruptOutcome = "redirected" | "forced_stop";
export type InterruptEntry = {
  turn: number;
  messageId: string;
  dispatcher: string | null;
  at: string;
  outcome: InterruptOutcome;
};

export type SelectionValues = { model: string | null; effort: string | null };
export type SelectionConfigIds = { model?: string; effort?: string };
export type Selection = {
  confirmedAt?: string;
  requested: SelectionValues;
  confirmed: SelectionValues;
};

export type ContextWindow = { used: number; size: number };

export type SessionLauncher = {
  /** Null if the original registry identity of a restored launcher is unknown. */
  registryId?: string | null;
  source:
    | "user-config"
    | "worktree-override"
    | "path"
    | "registry-install"
    | "pinned-npx"
    | "managed"
    | "npx"
    | "uvx";
  command: string;
  args: string[];
  version: string | null;
  spec?: string;
  defaults?: Record<string, string>;
  binDirectory?: string;
};

export type ToolSummary = {
  toolKind?: ToolKind;
  toolTitle?: string;
  toolName?: string;
};
export type DispatchFailure =
  | { code: "prompt_empty" }
  | { code: "target_unknown" }
  | { code: "target_not_installed" }
  | { code: "caller_required" }
  | { code: "caller_ambiguous" }
  | { code: "caller_conflict" }
  | { code: "caller_invalid" }
  | { code: "auth_required"; acpErrorCode?: number }
  | { code: "model_unavailable"; model?: string; acpErrorCode?: number }
  | { code: "effort_unavailable"; effort?: string; acpErrorCode?: number }
  | { code: "adapter_launch_failed"; errno?: string }
  | {
      code: "adapter_exited";
      exitCode?: number;
      signal?: string;
      acpErrorCode?: number;
    }
  | { code: "transport_closed" }
  | { code: "stop_reason"; stopReason?: string }
  | { code: "load_unsupported"; acpErrorCode?: number }
  | { code: "queue_timeout" }
  | { code: "owner_lost" }
  | { code: "interrupt_timeout" }
  | ({
      code: "permission_required" | "permission_rejected";
      acpErrorCode?: number;
    } & ToolSummary)
  | { code: "mode_unavailable" | "mode_unconfirmed"; acpErrorCode?: number };

export type ModelReport = {
  reportedModelSource: "adapter" | "unavailable" | "ambiguous";
  reportedModel?: string;
  reportedModels?: string[];
};

export type ResultFileOutcome = {
  resultFile: string | null;
  resultFileSource: "final" | "transcript" | null;
  resultFileError?: string;
};

export type DispatcherLocation = {
  dispatcherCwd: string;
  dispatcherProject: string;
};

/**
 * `resultFile`, `resultFileSource` and `resultFileError`: since 0.6.0.
 * `reportedModelSource` and `reportedModels`: since 0.6.0.
 */
export interface SessionRecord
  extends Partial<ResultFileOutcome>,
    Partial<DispatcherLocation>,
    Partial<ModelReport> {
  caller?: Caller | (CallerIdentity & { source?: undefined }) | null;
  /** Delivery of the opening prompt for this attempt. Legacy absence means unknown. */
  promptDelivered?: boolean | null;
  id: string;
  requestId?: string;
  /** Since 0.6.0. */
  group?: Group;
  /** Since 0.7.0. */
  host?: string;
  /** Since 0.6.0. */
  worktree?: Worktree;
  /** Since 0.6.0. */
  adapterProcess?: null | "starting" | { pid: number; pgid: number };
  requestIdScope?: "caller-project";
  resumedFromSessionId?: string;
  permissionMode?: PermissionMode;
  allowances?: string[];
  /** Explicit edit-mode policy inherited by terminal follow-ups. */
  acceptEdits?: boolean;
  permissionPending?: true;
  acpSessionId: string | null;
  /** Since 0.7.0. */
  dispatchDefaults?: DispatchDefaults;
  /** Since 0.7.0. */
  interruptNote?: boolean;
  /** Since 0.7.0. */
  interrupted?: InterruptEntry[];
  /** Since 0.7.0. */
  sessionMode?: { requested: string | null; applied: string | null };
  /** Since 0.7.0. */
  warnings?: string[];
  selection: Selection;
  selectionConfigIds?: SelectionConfigIds;
  restoreFailed?: true;
  contextWindow?: ContextWindow;
  target: string;
  targetId?: string;
  launcher?: SessionLauncher;
  cwd: string;
  dispatcher: string | null;
  status: SessionStatus;
  /** Since 0.6.0. */
  queuedAt?: string | null;
  /** Since 0.6.0. */
  runStartedAt?: string | null;
  timing?: {
    firstOutputAt: string | null;
    permissionWaitMs: number;
    queueWaitMs: number;
    /** Since 0.6.0. */
    slotWaitMs?: number;
  };
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  error?: string | null;
  failure?: DispatchFailure;
}

// `taube sessions watch`

/** One line of `taube sessions watch` in JSON output. */
export type SessionEvent =
  | { type: "snapshot"; sessions: SessionRecord[] }
  | { type: "status"; session: SessionRecord };

// Turn events

export type TextEvent = { type: "text"; at: string; text: string };
export type ToolEvent = {
  type: "tool";
  toolCallId: string;
  toolName?: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  startedAt: string;
  finishedAt: string | null;
};
export type SelectionChange = { from: string | null; to: string | null };
export type SelectionEvent = {
  type: "selection";
  at: string;
  model?: SelectionChange;
  effort?: SelectionChange;
};
export type PermissionEvent = {
  type: "permission";
  requestId: string;
  toolCallId?: string;
  at: string;
  expiresAt: string | null;
  decidedAt: string | null;
  toolKind: ToolKind;
  toolName?: string;
  description: string;
  options: { optionId: string; kind: PermissionOptionKind }[];
  outcome: "pending" | "selected" | "denied" | "expired" | "cancelled";
  optionId: string | null;
  optionKind: PermissionOptionKind | null;
  decidedBy:
    | "caller"
    | "deny"
    | "expiry"
    | "allowance"
    | "adapter"
    | "runner"
    | "interrupt"
    | null;
  allowance?: string;
};
export type TurnEvent =
  | ToolEvent
  | TextEvent
  | SelectionEvent
  | PermissionEvent;

// `taube sessions turns`

export type DiscardReason = "interrupt" | "forced_stop";
/** Since 0.7.0. */
export type InterruptedBy = {
  messageId: string;
  dispatcher: string | null;
  caller?: CallerIdentity;
  at: string;
  outcome: InterruptOutcome;
};

export type Turn = {
  promptDelivered?: boolean | null;
  firstOutputAt: string | null;
  omittedEvents: number;
  events?: TurnEvent[];
  number: number;
  messageId?: string;
  startedAt: string;
  finishedAt: string | null;
  status: SessionStatus;
  stopReason: string | null;
  prompt: string;
  response: string;
  finalResponse?: string;
  reportedModel?: string;
  /** Since 0.7.0. */
  interruptedBy?: InterruptedBy;
};

export type MessageStatus = "queued" | "delivered" | "discarded" | "unknown";
/** A prompt that was sent to a running session. */
export type TurnMessage = {
  promptDelivered?: boolean | null;
  messageId: string;
  status: MessageStatus;
  turnNumber: number | null;
  prompt?: string;
  queuedAt?: string;
  reason?: DiscardReason;
};

/** The output of `taube sessions turns`, and one line with `--watch`. */
export type TurnsSnapshot = {
  /** The remote host the line was read from with `--host`. Since 0.7.0. */
  host?: string;
  sessionId: string;
  permissionPending?: true;
  available: boolean;
  turns: Turn[];
  /** Events of a run before its first turn. */
  runEvents?: TurnEvent[];
  messages?: TurnMessage[];
};

/** An incremental update to the snapshot that precedes it. */
export type TurnChange =
  | {
      type: "turn";
      turn: Pick<
        Turn,
        | "number"
        | "startedAt"
        | "prompt"
        | "messageId"
        | "status"
        | "promptDelivered"
      >;
    }
  | {
      type: "turn_update";
      turn: number;
      fields: Partial<
        Pick<Turn, "firstOutputAt" | "omittedEvents" | "promptDelivered">
      >;
    }
  /** `turn` is null for a run event. `index` is the position in the event list. */
  | { type: "event"; turn: number | null; index: number; event: TurnEvent }
  | {
      type: "text";
      turn: number;
      index: number | null;
      at?: string;
      append?: string;
      responseAppend: string;
    }
  | ({ type: "turn_end"; turn: number } & Pick<
      Turn,
      | "status"
      | "finishedAt"
      | "stopReason"
      | "finalResponse"
      | "reportedModel"
      | "interruptedBy"
    >)
  | { type: "message"; message: TurnMessage };

export type TurnSessionState = {
  type: "session";
  status: SessionStatus;
  available: boolean;
  permissionPending?: true;
};

/**
 * One line of `taube sessions turns --watch --deltas`. `seq` counts lines
 * from 0 within one invocation.
 */
export type TurnDelta = (
  | ({ type: "snapshot" } & TurnsSnapshot)
  | TurnChange
  | TurnSessionState
) & {
  seq: number;
  /** The remote host the line was read from with `--host`. Since 0.7.0. */
  host?: string;
};
