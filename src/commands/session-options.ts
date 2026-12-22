// Session subcommands share these schemas with the caller validating an SSH request.
import { callerOptions } from "../caller.ts";
import { permissionModeOptions } from "../permission.ts";

const scopeOptions = {
  dispatcher: { type: "string" },
  mine: { type: "boolean" },
  all: { type: "boolean" },
} as const;

export const pushOptions = {
  ...scopeOptions,
  ...callerOptions,
  help: { type: "boolean", short: "h" },
} as const;

export const resumeOptions = {
  ...callerOptions,
  dispatcher: scopeOptions.dispatcher,
  mine: scopeOptions.mine,
  "request-id": { type: "string", multiple: true },
  prompt: { type: "string" },
  "prompt-file": { type: "string" },
  output: { type: "string" },
  "queue-timeout-ms": { type: "string" },
  ...permissionModeOptions,
  "installed-only": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export function controlOptions(command: "send" | "compact" | "stop") {
  return {
    ...scopeOptions,
    ...callerOptions,
    ...(command === "stop"
      ? {
          group: { type: "string" as const },
          force: { type: "boolean" as const },
        }
      : {}),
    ...(command === "send"
      ? {
          interrupt: { type: "boolean" as const },
          "discard-queued": { type: "boolean" as const },
          force: { type: "boolean" as const },
          "interrupt-timeout-ms": { type: "string" as const },
        }
      : {}),
    alias: { type: "string", multiple: true },
    "request-id": { type: "string", multiple: true },
    prompt: { type: "string" },
    "prompt-file": { type: "string" },
    help: { type: "boolean", short: "h" },
  } as const;
}

export const turnsOptions = {
  ...scopeOptions,
  ...callerOptions,
  alias: { type: "string", multiple: true },
  "request-id": { type: "string", multiple: true },
  watch: { type: "boolean" },
  deltas: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export const waitOptions = {
  ...scopeOptions,
  ...callerOptions,
  alias: { type: "string", multiple: true },
  "request-id": { type: "string", multiple: true },
  "timeout-ms": { type: "string" },
  group: { type: "string" },
  any: { type: "boolean" },
  exact: { type: "boolean" },
  "exact-turn": { type: "string" },
  "until-question": { type: "boolean" },
  "include-attachments": { type: "boolean" },
  "result-file": { type: "string" },
  "result-dir": { type: "string" },
  "include-result": { type: "boolean" },
  "include-response": { type: "boolean" },
  "include-final-response": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export const pruneOptions = {
  ...scopeOptions,
  "older-than": { type: "string" },
  "max-bytes": { type: "string" },
  "remove-worktree": { type: "string" },
  "discard-commits": { type: "boolean" },
  apply: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export function permissionOptions(list: boolean) {
  return {
    ...callerOptions,
    dispatcher: scopeOptions.dispatcher,
    ...(list ? { group: { type: "string" as const } } : {}),
    wait: { type: "boolean" },
    "include-action": { type: "boolean" },
    "report-finished": { type: "boolean" },
    option: { type: "string", multiple: true },
    cancel: { type: "boolean", multiple: true },
    help: { type: "boolean", short: "h" },
  } as const;
}

export function listOptions(watching: boolean) {
  return {
    ...scopeOptions,
    ...callerOptions,
    ...(!watching ? { group: { type: "string" as const } } : {}),
    alias: { type: "string", multiple: true },
    status: { type: "string" },
    output: { type: "string" },
    id: { type: "string" },
    "request-id": { type: "string" },
    once: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } as const;
}

export const questionOptions = {
  choose: { type: "string" },
  "question-id": { type: "string" },
  text: { type: "string" },
  other: { type: "string" },
  comment: { type: "string" },
  attach: { type: "string", multiple: true },
  out: { type: "string", short: "o" },
  output: { type: "string" },
  "relay-attachments": { type: "boolean" },
  "relay-attachment-info": { type: "boolean" },
  "relay-attachment-bytes": { type: "boolean" },
  "relay-binary-attachments": { type: "boolean" },
  ...callerOptions,
  dispatcher: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export const sessionOptions = new Map<
  string,
  import("node:util").ParseArgsOptionsConfig
>([
  ["list", listOptions(false)],
  ["watch", listOptions(true)],
  ["push", pushOptions],
  ["resume", resumeOptions],
  ["continue", resumeOptions],
  ["send", controlOptions("send")],
  ["compact", controlOptions("compact")],
  ["stop", controlOptions("stop")],
  ["turns", turnsOptions],
  ["wait", waitOptions],
  ["prune", pruneOptions],
  ["permission", permissionOptions(false)],
  ["permissions", permissionOptions(true)],
  ["questions", questionOptions],
  ["answer", questionOptions],
  ["attachment", questionOptions],
]);
