// Public wire contract of sessions watch and turns. Keep declarations standalone.
// Optional fields may be absent on older releases. See the CLI stream contract.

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
type FileTool = "read" | "edit" | "delete" | "move" | "search";
type AgentTool = "execute" | "think" | "fetch" | "switch_mode" | "other";
export type ToolKind = FileTool | AgentTool;
export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";
export type PermissionOptionKind = `${"allow" | "reject"}_${"once" | "always"}`;

// Session record

export type CallerIdentity = { host: string; conversationId: string };
type CallerSource = "detected" | "provided";
export type ResolvedCaller = CallerIdentity & { source: CallerSource };
type NoIdentity = Record<keyof CallerIdentity, null>;
export type UnknownCaller = { source: "unknown" } & NoIdentity;
export type Caller = ResolvedCaller | UnknownCaller;

export type Group = { id: string; index: number; label: string; size: number };

export type WorktreeChanges = {
  exists: boolean;
  merged: boolean | null;
} & Record<
  "commits" | "files" | "added" | "removed" | "uncommitted",
  number | null
>;
export type Worktree = Record<
  "path" | "branch" | "base" | "rootSessionId",
  string
> & {
  repository?: {
    id: string;
    generation?: string;
    source: "url" | "local";
    url: string | null;
    sourceDirty?: boolean;
  };
  delivery?: Record<"oid" | "headOid" | "errorCode", string | null> & {
    mode: "host" | "push";
    status: "pending" | "ready" | "pushed" | "failed" | "fetched";
    ref: string;
    updatedAt: string;
    uncommitted: number | null;
    partial?: boolean;
  };
  pushCheck?: "dry_run_passed" | "unsupported";
  notes?: string[];
  baseRef: string | null;
  dirtyAtStart: boolean;
  changes: WorktreeChanges | null;
  changesSeq: number;
  changesError?: string;
};

export type PermissionMode = "deny" | "caller";

export type DefaultSource = "cli" | "target" | "defaults" | "builtin";
export type DispatchDefaults = {
  target: string | null;
  values: SelectionValues & {
    permissionMode: PermissionMode;
    output: "text" | "json";
    allow: string[];
    sessionMode: string | null;
    /** Deprecated alias of `sessionMode`. Removed in a later release. */
    mode: string | null;
    interruptNote: boolean;
  };
  sources: { allow: DefaultSource[] } & Record<
    "permissionMode" | "output" | "interruptNote",
    DefaultSource
  > &
    Record<keyof SelectionValues | "sessionMode" | "mode", DefaultSource>;
};

export type InterruptOutcome = "redirected" | "forced_stop";
export type InterruptEntry = { turn: number } & Pick<
  InterruptedBy,
  "messageId" | "dispatcher" | "at" | "outcome"
>;

export type SelectionValues = { model: string | null; effort: string | null };
export type SelectionConfigIds = { model?: string; effort?: string };
export type Selection = {
  confirmedAt?: string;
  requested: SelectionValues;
  confirmed: SelectionValues;
};

/** Since 0.9.0. Cumulative session cost in the adapter's own unit. */
export type ReportedCost = { amount: number; currency: string };

/** Since 0.9.0, cost holds the last valid usage_update.cost for this run. */
export type ContextWindow = { used: number; size: number; cost?: ReportedCost };

type ConfiguredLauncher = "user-config" | "worktree-override" | "path";
type PackageLauncher = "registry-install" | "pinned-npx";
type InstalledLauncher = PackageLauncher | "managed" | "npx" | "uvx";
export type SessionLauncher = {
  /** Null if the original registry identity of a restored launcher is unknown. */
  registryId?: string | null;
  source: ConfiguredLauncher | InstalledLauncher;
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
type CallerFailureCode =
  `caller_${"required" | "ambiguous" | "conflict" | "invalid"}`;
type CodeFailure<T extends string> = { [K in T]: { code: K } }[T];

type SourceFailure = "local_ref_missing" | "source_incomplete";
type FormatFailure = "object_format_unsupported" | "transfer_incomplete";
type ResultFailure = `result_${"unavailable" | "ref_conflict"}`;
type TransferFailure = SourceFailure | FormatFailure | ResultFailure;
type CheckFailure = "ref_not_found" | "auth_failed" | "fetch_failed";
type AccessFailure = CheckFailure | "push_preflight_failed";
type RepositoryFailure = UrlFailure | GitFailure | AccessFailure;
type UrlFailure = "url_invalid" | "url_has_credentials" | "transport_denied";
type GitFailure = "config_unsafe" | "transfer_timeout" | "prepare_failed";
export type DispatchFailure =
  | CodeFailure<
      | "git_missing"
      | `repo_${RepositoryFailure | TransferFailure | "wrong_destination"}`
    >
  | CodeFailure<`setup_${"failed" | "timeout" | "profile_unknown" | "tool_missing"}`>
  | CodeFailure<CallerFailureCode>
  | {
      code: "required_tool_unavailable";
      tools: Partial<Record<CallerTool, string>>;
    }
  | { code: "prompt_empty" | "request_id_conflict" | "request_id_legacy" }
  | { code: "request_start_uncertain" | "receiver_home_unverified" }
  /** Since 0.9.0. */
  | CodeFailure<"worktree_not_a_repository" | "worktree_base_unknown">
  | { code: "host_too_old" | "target_unknown" | "target_not_installed" }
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
  | CodeFailure<"mcp_transport_unsupported" | "mcp_registration_failed">
  | { code: "load_unsupported"; acpErrorCode?: number }
  | CodeFailure<"queue_timeout" | "owner_lost" | "interrupt_timeout">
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
export type CallerTool = "ask_caller" | "progress" | "brief";
/** Since 0.9.0. Legacy absence means the tool state is unknown. */
export type CallerToolAvailability = Record<
  CallerTool,
  {
    state: "candidate" | "available" | "unavailable" | "pending";
    reason: string | null;
  }
>;
export type SessionProgress = Record<"phase" | "at", string> & {
  note?: string;
} & Partial<Record<"step" | "total", number>>;

/** Since 0.9.0. Public lifecycle summaries omit private question content. */
type QuestionEvent = Record<"at" | "questionId", string> & {
  /** Since 0.9.0. Omitted on entries without an admission kind. */
  kind?: "text" | "single" | "multi";
};

/** Since 0.9.0. */
export type CallerEvent = { seq?: number; originatingTurn?: number } & (
  | ({ type: "question_asked" } & QuestionEvent)
  | ({
      type: "question_answered";
      delivery: "tool_result" | "follow_up";
      autoApplied: boolean;
    } & QuestionEvent)
  | ({
      type: "question_closed";
      reason: "cancelled" | "expired";
    } & QuestionEvent)
  | ({ type: "progress" } & SessionProgress)
);

type PendingRequests = {
  permissionPending?: true;
  /** Since 0.9.0. */
  questionPending?: true;
};

/** Since 0.9.0. */
type CallerToolProjection = {
  callerTools?: CallerToolAvailability;
  progress?: SessionProgress;
  questionId?: string;
  eventWatermark?: number;
};

export interface SessionRecord
  extends Partial<ResultFileOutcome>,
    Partial<DispatcherLocation>,
    Partial<ModelReport>,
    PendingRequests,
    CallerToolProjection {
  /** Since 0.8.0. Execution that issued this workflow turn. */
  workflow?: { runId: string; step: string };
  caller?: Caller | (CallerIdentity & { source?: undefined }) | null;
  /** Delivery of the opening prompt for this attempt. Legacy absence means unknown. */
  promptDelivered?: boolean | null;
  id: string;
  requestId?: string;
  /** Since 0.6.0. */
  group?: Group;
  /** Since 0.7.0. */
  host?: string;
  /** Since 0.9.0. Display name of the machine that relayed this run over SSH. */
  origin?: { hostname: string };
  /** Since 0.9.0. */
  setup?: {
    profile: string;
    status: "pending" | "running" | "completed" | "failed" | "interrupted";
    exitCode: number | null;
    durationMs: number;
    errorCode: string | null;
  };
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
  /** Since 0.9.0. Latest in-turn activity for this run, in UTC ISO 8601 with milliseconds. */
  lastActivityAt?: string;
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
  | { type: "status"; session: SessionRecord }
  | (CallerEvent & {
      sessionId: string;
      /** Since 0.9.0. The receiving host alias on relayed events. */
      host?: string;
    });

/** Version of the separate workflow NDJSON protocol. */
export const workflowStreamVersion = 1;
export type WorkflowCheckout = { path: string; branch: string };
export type WorkflowStatus = "running" | "completed" | "failed" | "interrupted";
export type WorkflowNodeStatus = WorkflowStatus | "pending" | "skipped";
export type WorkflowTotals = Record<
  "dispatches" | "retries" | "schemaRetries" | "ms",
  number
>;
export type RunSummary = Record<"runId" | "dispatcher" | "startedAt", string> &
  Record<"ownerDispatcher" | "finishedAt" | "limit", string | null> & {
    caller: Caller;
    workflow: { name: string | null; file: string | null };
    /** Since 0.9.0. Marker for the additive workflow summary fields. */
    summaryVersion?: 1;
    /** Since 0.9.0. Effective saved launch budgets. runTimeout is in seconds. */
    maxDispatches?: number;
    runTimeout?: number;
    concurrency?: number;
    /** Since 0.9.0. Invocation directory, visible within the same scope as workflow.file. */
    cwd?: string;
    /** Since 0.9.0. Distinct harness names observed in dispatch receipts across the run. */
    observedHarnesses?: string[];
    /** Since 0.9.0. Latest observed journal epoch, starting at 1. */
    journalEpoch?: number;
    status: WorkflowStatus;
    stub: boolean;
    totals: WorkflowTotals;
    current: {
      path: string;
      round: { n: number; max: number } | null;
      spread: { done: number; total: number } | null;
    } | null;
    error: { path: string | null; code: string; message: string } | null;
    worktree: WorkflowCheckout | null;
  };
export type WorkflowNode = Record<"path" | "staticPath", string> &
  Record<"parent" | "when" | "continues" | "until", string | null> &
  Record<"max" | "minOk" | "itemCount" | "valueBytes", number | null> & {
    kind: "agent" | "transform" | "loop" | "workflow" | "spread";
    reads: string[];
    status: WorkflowNodeStatus;
    worktree: WorkflowCheckout | null;
    children: WorkflowNode[];
  };
export type WorkflowValueDescriptor = {
  type: string;
  bytes: number;
  count?: number;
};
export type WorkflowEventData = {
  run_started: { inputs: { name: string; type: string }[] };
  run_continued: Record<string, never>;
  step_started: Record<string, never>;
  step_finished: {
    status: WorkflowNodeStatus;
    ms: number;
    result: WorkflowValueDescriptor | null;
  };
  dispatch_started: {
    requestId: string | null;
    target: string | null;
    readOnly: boolean;
    schema: { type: string } | null;
    promptBytes: number | null;
  };
  dispatch_finished: WorkflowEventData["follow_up"] & {
    harness: string | null;
    status: string;
    promptDelivered: boolean | null;
    failure: string | null;
    ms: number;
    reply: WorkflowValueDescriptor | null;
  };
  follow_up: Record<"requestId" | "sessionId" | "acpSessionId", string | null>;
  retry: { requestId: string | null; retry: number };
  schema_retry: { requestId: string | null; correction: number };
  round_started: { round: number; max: number };
  round_finished: { round: number; until: boolean };
  state_changed: { round: number; state: WorkflowValueDescriptor | null };
  structure_checked: { nodes: WorkflowNode[] };
  spread_started: { total: number };
  spread_element_started: {
    index: number;
    item: WorkflowValueDescriptor | null;
  };
  spread_element_finished: { index: number; done: number };
  spread_joined: { ok: number; errors: number };
  permission_pending: { requestId: string | null };
  /** Since 0.9.0. */
  question_pending: { questionId: string | null; sessionId: string | null };
  limit_reached: { limit: string | null };
  run_output: { result: WorkflowValueDescriptor | null };
  run_finished: { status: WorkflowStatus; totals: WorkflowTotals };
  worktree_bound: { worktree: WorkflowCheckout | null };
  run_worktree: { worktree: WorkflowCheckout | null };
  /** Since 0.9.0. Identity of a journal record without a public payload mapping. */
  opaque: { sourceType: string };
};
export type WorkflowPublicEvent = {
  [K in keyof WorkflowEventData]: Record<"runId" | "at", string> &
    Record<"epoch" | "seq", number> & {
      v: 1;
      path: string | null;
      type: K;
      data: WorkflowEventData[K];
    };
}[keyof WorkflowEventData];
export type WorkflowStreamLine = { version: 1 } & (
  | { type: "snapshot"; runs: RunSummary[] }
  | { type: "run"; run: RunSummary }
  | { type: "removed"; runId: string }
  | { type: "tree"; runId: string; throughSeq: number; nodes: WorkflowNode[] }
  | { type: "event"; event: WorkflowPublicEvent }
  | { type: "end"; runId: string; status: WorkflowStatus }
);

// Turn events

export type TextEvent = { type: "text"; at: string; text: string };
export type ToolEvent = Record<"toolCallId" | "title" | "startedAt", string> & {
  type: "tool";
  toolName?: string;
  kind: ToolKind;
  status: ToolCallStatus;
  finishedAt: string | null;
};
export type SelectionChange = { from: string | null; to: string | null };
export type SelectionEvent = {
  type: "selection";
  at: string;
  model?: SelectionChange;
  effort?: SelectionChange;
};
type AutomaticDecision = "adapter" | "allowance" | "runner" | "interrupt";
export type PermissionEvent = Record<
  "at" | "requestId" | "description",
  string
> &
  Record<"expiresAt" | "decidedAt" | "optionId", string | null> & {
    type: "permission";
    toolCallId?: string;
    toolKind: ToolKind;
    toolName?: string;
    options: { optionId: string; kind: PermissionOptionKind }[];
    outcome: "pending" | "selected" | "denied" | "expired" | "cancelled";
    optionKind: PermissionOptionKind | null;
    decidedBy: "caller" | "deny" | "expiry" | AutomaticDecision | null;
    allowance?: string;
  };
export type TurnEvent =
  | ToolEvent
  | TextEvent
  | SelectionEvent
  | PermissionEvent
  | CallerEvent;

// `taube sessions turns`

export type DiscardReason = "interrupt" | "forced_stop";
/** Since 0.7.0. */
export type InterruptedBy = Record<"messageId" | "at", string> & {
  dispatcher: string | null;
  caller?: CallerIdentity;
  outcome: InterruptOutcome;
};

export type Turn = Record<"startedAt" | "prompt" | "response", string> &
  Record<"number" | "omittedEvents", number> & {
    /** Since 0.9.0. The question this prompt answers. */
    answersQuestionId?: string;
    promptDelivered?: boolean | null;
    firstOutputAt: string | null;
    events?: TurnEvent[];
    messageId?: string;
    finishedAt: string | null;
    status: SessionStatus;
    stopReason: string | null;
    finalResponse?: string;
    reportedModel?: string;
    /** Since 0.7.0. */
    interruptedBy?: InterruptedBy;
  };

export type MessageStatus = "queued" | "delivered" | "discarded" | "unknown";
/** A prompt that was sent to a running session. */
export type TurnMessage = {
  /** Since 0.9.0. The question this prompt answers. */
  answersQuestionId?: string;
  promptDelivered?: boolean | null;
  messageId: string;
  status: MessageStatus;
  turnNumber: number | null;
  prompt?: string;
  queuedAt?: string;
  reason?: DiscardReason;
};

/** The output of `taube sessions turns`, and one line with `--watch`. */
export type TurnsSnapshot = PendingRequests &
  CallerToolProjection & {
    /** The remote host the line was read from with `--host`. Since 0.7.0. */
    host?: string;
    sessionId: string;
    available: boolean;
    turns: Turn[];
    /** Events recorded outside an active turn. */
    runEvents?: TurnEvent[];
    messages?: TurnMessage[];
  };

/** An incremental update to the snapshot that precedes it. */
export type TurnChange =
  | {
      type: "turn";
      turn: Pick<Turn, "number" | "startedAt" | "prompt" | "status"> &
        Pick<Turn, "messageId" | "promptDelivered" | "answersQuestionId">;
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
      "status" | "finishedAt" | "stopReason" | "finalResponse"
    > &
      Pick<Turn, "reportedModel" | "interruptedBy">)
  | { type: "message"; message: TurnMessage };

export type TurnSessionState = PendingRequests &
  CallerToolProjection & {
    type: "session";
    status: SessionStatus;
    available: boolean;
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
