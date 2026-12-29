// A workflow child acknowledges the live ACP session before reading its prompt.
import { isRecord } from "../shared/record.ts";

export type PreparedConversation = {
  requestId: string;
  sessionId: string;
  native: string;
  resumed: boolean;
};

export function preparedConversation(message: unknown) {
  if (!isRecord(message) || !isRecord(message.workflowPrepared)) return;
  const { requestId, sessionId, native, resumed } = message.workflowPrepared;
  if (
    typeof requestId === "string" &&
    typeof sessionId === "string" &&
    sessionId.trim() &&
    typeof native === "string" &&
    native.trim() &&
    typeof resumed === "boolean"
  )
    return { requestId, sessionId, native, resumed };
  throw Error("Invalid workflow preparation acknowledgement.");
}

export function acknowledgePreparation(prepared: PreparedConversation) {
  return new Promise<void>((resolve, reject) => {
    if (!process.connected || !process.send) {
      reject(Error("Workflow preparation channel is closed."));
      return;
    }
    process.send({ workflowPrepared: prepared }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
