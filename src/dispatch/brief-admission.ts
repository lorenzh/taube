// Bound the complete MCP result before offering the immutable brief.
import { questionControlBytes, questionLimit } from "../sessions/question.ts";
import { stampResult, statelessResultLimit } from "./stateless-mcp.ts";

export function briefResultUpperBound(brief: string) {
  const emptyHistory = {
    content: [{ type: "text", text: JSON.stringify({ brief, questions: [] }) }],
  };
  const encoded = stampResult("tools/call", emptyHistory, "taube-caller");
  // Question and answer records each pass the serialized control-size check.
  // JSON already escapes controls, and the outer text string can at most
  // double its bytes by escaping quotes and backslashes again.
  const wrapper =
    Buffer.byteLength(JSON.stringify({ question: 0, answer: 0 })) - 2;
  const history =
    questionLimit * (2 * (2 * questionControlBytes + wrapper) + 1);
  return Buffer.byteLength(JSON.stringify({ result: encoded })) + history;
}

export function briefAvailability(brief: string, measuredResultBytes?: number) {
  if (
    !Number.isSafeInteger(measuredResultBytes) ||
    !measuredResultBytes ||
    measuredResultBytes < 0
  )
    return "unverified_profile";
  return briefResultUpperBound(brief) <=
    Math.min(measuredResultBytes, statelessResultLimit)
    ? null
    : "brief_too_large";
}
