// The output fields that skills and guides may name next to a command
// (test/doc-output-fields.test.ts). A `contract` entry lists fields of a type
// of src/contract.ts and tsc checks each path against it. A `cli-only` entry
// lists fields that only the CLI prints, with the reason.
import type {
  CallerEvent,
  SessionEvent,
  SessionRecord,
  Turn,
  TurnMessage,
  TurnsSnapshot,
} from "../../src/contract.ts";

// `a.b` for every nested field `b` of field `a`, to a depth of four. Arrays
// continue with the element type; a union continues with every member.
type Paths<T, D extends unknown[] = []> = D["length"] extends 4
  ? never
  : T extends readonly (infer E)[]
    ? Paths<E, D>
    : T extends object
      ? {
          [K in keyof T & string]:
            | K
            | (NonNullable<T[K]> extends object
                ? `${K}.${Paths<NonNullable<T[K]>, [...D, 0]>}`
                : never);
        }[keyof T & string]
      : never;

export type OutputEntry =
  | { source: "contract"; type: string; fields: string[] }
  | { source: "cli-only"; reason: string; fields: string[] };
export type OutputFields = Record<string, OutputEntry[]>;

function contract<T>(type: string) {
  return (...fields: Paths<T>[]): OutputEntry => ({
    source: "contract",
    type,
    fields,
  });
}

function cliOnly(reason: string, ...fields: string[]): OutputEntry {
  return { source: "cli-only", reason, fields };
}

const record = contract<SessionRecord>("SessionRecord");
const snapshot = contract<TurnsSnapshot>("TurnsSnapshot");
const turn = contract<Turn>("Turn");
const message = contract<TurnMessage>("TurnMessage");

const noType = "the output of surfaces has no type in src/contract.ts";
const surfaceFields = cliOnly(
  noType,
  "detectedFrom.command",
  "detectedFrom.installHint",
  "installedOnlyEligible",
  "configError",
  "overlayError",
  "registryWarning",
  "registryVersion",
  "updateAvailable",
  "installedVersion",
  "latestVersion",
  "launcher.onPath",
  "launcher.command",
  "checkedAt",
);

const callerEvent = contract<CallerEvent>("CallerEvent");
const callerState = record(
  "callerTools",
  "callerTools.ask_caller.state",
  "callerTools.ask_caller.reason",
  "callerTools.progress.state",
  "callerTools.progress.reason",
  "callerTools.brief.state",
  "callerTools.brief.reason",
  "questionPending",
  "questionId",
  "eventWatermark",
  "progress.phase",
);

// The commands whose output the guides describe. A sentence that names one of
// them may name only the fields listed here. Other commands are not checked.
export const outputFields: OutputFields = {
  surfaces: [
    surfaceFields,
    cliOnly(
      "configured hosts are a separate CLI projection",
      "hosts",
      "probeStatus",
      "errorCode",
      "fix",
      "authState",
      "checkedAt",
    ),
  ],
  "surfaces --models": [
    surfaceFields,
    cliOnly(
      "the models probe has no type in src/contract.ts",
      "modelIds",
      "modelError",
      "effortOption",
      "effortIds",
      "modeIds",
    ),
  ],
  dispatch: [
    record(
      "id",
      "reportedModel",
      "resumedFromSessionId",
      "worktree.dirtyAtStart",
      "worktree.notes",
    ),
    callerState,
    cliOnly("the receipt of a detached dispatch", "sessionId", "requestId"),
    cliOnly("the legacy code of a failed JSON dispatch", "errorCode"),
  ],
  "sessions list": [
    callerState,
    record(
      "caller.conversationId",
      "dispatcherCwd",
      "exitCode",
      "failure.code",
      "origin",
      "origin.hostname",
      "selection.confirmed",
      "reportedModel",
      "origin.hostname",
      "worktree.dirtyAtStart",
    ),
    cliOnly(
      "the list-only scope aggregate",
      "outOfScope.sessions",
      "outOfScope.remote",
    ),
    cliOnly(
      "aggregate counts in the ordinary sessions list response",
      "outOfScope",
      "outOfScope.sessions",
      "outOfScope.remote",
    ),
  ],
  "sessions watch": [
    record(
      "lastActivityAt",
      "acpSessionId",
      "permissionPending",
      "failure.code",
      "origin",
      "origin.hostname",
      "worktree.dirtyAtStart",
    ),
    callerState,
    callerEvent(
      "type",
      "seq",
      "questionId",
      "originatingTurn",
      "kind",
      "delivery",
      "autoApplied",
    ),
    contract<SessionEvent>("SessionEvent")("host"),
  ],
  "sessions wait": [
    record("worktree.delivery"),
    callerState,
    cliOnly(
      "authorized question attachments in JSON waits",
      "attachments",
      "attachments.id",
      "attachments.name",
      "attachments.mimeType",
      "attachments.size",
      "attachments.dataBase64",
      "attachmentsOmitted",
    ),
    record(
      "failure.code",
      "reportedModel",
      "reportedModelSource",
      "selection.confirmed",
      "timing.firstOutputAt",
      "timing.permissionWaitMs",
      "timing.queueWaitMs",
    ),
    turn("interruptedBy"),
    cliOnly("a member of a group wait", "registrationError"),
  ],
  "sessions turns": [
    snapshot("sessionId", "messages", "permissionPending"),
    turn("promptDelivered", "interruptedBy", "reportedModel"),
    message("messageId", "turnNumber", "answersQuestionId"),
    turn("answersQuestionId"),
    callerEvent("type", "seq", "questionId", "kind", "delivery", "autoApplied"),
  ],
  "sessions questions": [
    cliOnly(
      "authorized private question records",
      "sessionId",
      "questionPending",
      "questions",
      "recoveryPending",
    ),
  ],
  "sessions answer": [
    cliOnly("answer receipt", "sessionId", "questionId", "receiptId"),
  ],
  "sessions attachment": [cliOnly("download destination", "path")],
  "sessions send": [
    cliOnly("the receipt of sessions send", "sessionId", "messageId"),
    cliOnly(
      "a config key named beside the interrupt note",
      "defaults.interruptNote",
    ),
  ],
  "sessions permission": [
    cliOnly(
      "a pending permission request has no type in src/contract.ts",
      "expiresAt",
    ),
  ],
  "workflow questions": [
    cliOnly(
      "authorized pending workflow questions",
      "questions",
      "questions.sessionId",
      "questions.question",
      "questions.step",
    ),
  ],
  "workflow wait": [
    cliOnly(
      "terminal workflow result",
      "runId",
      "status",
      "output",
      "error",
      "totals",
    ),
  ],
  "sessions compact": [record("contextWindow")],
  "sessions resume": [record("selection.requested", "selection.confirmed")],
  "sessions continue": [record("selection.requested", "selection.confirmed")],
};
