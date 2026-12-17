// The output fields that skills and guides may name next to a command
// (test/doc-output-fields.test.ts). A `contract` entry lists fields of a type
// of src/contract.ts and tsc checks each path against it. A `cli-only` entry
// lists fields that only the CLI prints, with the reason.
import type {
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

// The commands whose output the guides describe. A sentence that names one of
// them may name only the fields listed here. Other commands are not checked.
export const outputFields: OutputFields = {
  surfaces: [surfaceFields],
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
    ),
    cliOnly("the receipt of a detached dispatch", "sessionId", "requestId"),
    cliOnly("the legacy code of a failed JSON dispatch", "errorCode"),
  ],
  "sessions list": [
    record(
      "caller.conversationId",
      "dispatcherCwd",
      "exitCode",
      "failure.code",
      "origin",
      "origin.hostname",
      "selection.confirmed",
      "reportedModel",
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
      "acpSessionId",
      "permissionPending",
      "failure.code",
      "origin",
      "origin.hostname",
    ),
  ],
  "sessions wait": [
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
    message("messageId", "turnNumber"),
  ],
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
  "sessions compact": [record("contextWindow")],
  "sessions resume": [record("selection.requested", "selection.confirmed")],
  "sessions continue": [record("selection.requested", "selection.confirmed")],
};
