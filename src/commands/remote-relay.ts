// Relay-only argument handling for a remote session command: attachment
// framing and the flag combinations the receiver cannot serve.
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
