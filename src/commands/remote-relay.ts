// Handles argument and result formats at the caller's end of a remote relay.

import type { DispatchDefaults } from "../contract.ts";
import { gitMissingDiagnostic } from "../dispatch-error.ts";
import type { Receive } from "../remote/relay-output.ts";
import { isRecord } from "../shared/record.ts";
import type { RemoteOptions as Parsed } from "./remote-options.ts";

export async function remoteAttachmentRelay(command: string, p: Parsed) {
  if (command !== "sessions") return;
  if (p.positionals[0] === "answer" && p.values.has("attach")) {
    const { attachmentFiles } = await import("./session-questions.ts");
    const files = await attachmentFiles(p.values.get("attach") ?? []);
    const { encodeAttachments } = await import(
      "../sessions/attachment-frames.ts"
    );
    return {
      flags: ["--relay-binary-attachments"],
      input: encodeAttachments(files),
    };
  }
}
export function validateRemoteWait(command: string, p: Parsed) {
  if (
    command === "sessions" &&
    p.positionals[0] === "wait" &&
    p.values.has("until-question") &&
    [
      "exact-turn",
      "result-file",
      "result-dir",
      "include-result",
      "include-response",
      "include-final-response",
    ].some((flag) => p.values.has(flag))
  )
    throw new Error(
      "--until-question cannot be combined with exact turn or result options.",
    );
}

export function format(cmd: string, p: Parsed, d: DispatchDefaults) {
  if (cmd === "surfaces") return "raw";
  if (cmd === "dispatch")
    return p.values.has("detach") || d.values.output === "json"
      ? "json"
      : "raw";
  if (p.get("output") === "text") return "raw";
  if (
    ["resume", "continue"].includes(p.positionals[0]) &&
    d.values.output !== "json"
  )
    return "raw";
  return ["watch", "turns", "permissions"].includes(p.positionals[0])
    ? "lines"
    : "json";
}

export function repositoryResponse(host: string, receive?: Receive): Receive {
  return async (value) => {
    // Bind the fix to the selected host even for older receivers.
    if (
      isRecord(value) &&
      isRecord(value.failure) &&
      value.failure.code === "git_missing"
    )
      Object.assign(value, gitMissingDiagnostic(host));
    if (
      isRecord(value) &&
      typeof value.sessionId === "string" &&
      value.pushCheck === undefined
    ) {
      value.pushCheck = "unsupported";
      if (isRecord(value.worktree)) value.worktree.pushCheck = "unsupported";
    }
    return receive ? receive(value) : value;
  };
}
