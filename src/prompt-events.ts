import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

type AcpEvent = {
  id?: string | number;
  method?: string;
  params?: {
    update?: {
      sessionUpdate?: string;
      content?: { type?: string; text?: string };
    };
  };
  result?: { stopReason?: string };
  error?: { message?: string };
};

export type PromptResult = {
  malformed: boolean;
  stopReason?: string;
  lastError?: string;
};

function parseEvent(line: string): AcpEvent | undefined {
  try {
    const event = JSON.parse(line);
    if (event && typeof event === "object") return event;
  } catch {
    // Keep reading so later assistant text can still reach stdout.
  }
}

function assistantText(event: AcpEvent) {
  const update = event.params?.update;
  if (
    event.method === "session/update" &&
    update?.sessionUpdate === "agent_message_chunk" &&
    update.content?.type === "text" &&
    typeof update.content.text === "string"
  ) {
    return update.content.text;
  }
}

export async function readPromptEvents(
  input: Readable,
  writeText: (chunk: string) => Promise<void>,
): Promise<PromptResult> {
  const result: PromptResult = { malformed: false };
  let promptId: AcpEvent["id"];
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const event = parseEvent(line);
    if (!event) {
      result.malformed = true;
      continue;
    }

    if (event.method === "session/prompt") promptId = event.id;
    const chunk = assistantText(event);
    if (chunk !== undefined) await writeText(chunk);
    if (
      promptId !== undefined &&
      event.id === promptId &&
      typeof event.result?.stopReason === "string"
    ) {
      result.stopReason = event.result.stopReason;
    }
    if (typeof event.error?.message === "string") {
      result.lastError = event.error.message;
    }
  }
  return result;
}
