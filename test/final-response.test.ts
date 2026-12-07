import { expect, test } from "bun:test";
import type { ContentChunk } from "@agentclientprotocol/sdk";
import { FinalResponseCapture, messageKey } from "../src/final-response.ts";

const text = (
  value: string,
  messageId?: string,
  phase?: string,
): ContentChunk => ({
  content: { type: "text", text: value },
  messageId,
  _meta: phase ? { codex: { phase } } : undefined,
});

function response(...chunks: ContentChunk[]) {
  const turn = new FinalResponseCapture();
  for (const chunk of chunks) turn.add(chunk);
  return turn.response();
}

test("only explicit ACP fields identify answers", () => {
  const anonymous: ContentChunk = {
    content: { type: "text", text: "FINAL ANSWER" },
    _meta: { phase: "final_answer", messageId: "chunk", chunkId: 1 },
  };
  expect(response()).toBeNull();
  expect(response(anonymous)).toBeNull();
  expect(response(text("known", "id"), anonymous)).toBeNull();
  expect(response(anonymous, text("known", "id"))).toBeNull();
  expect(response(text("progress", "id", "commentary"))).toBeNull();
  expect(response(text("progress", "id", "unknown"))).toBeNull();
  expect(
    response(text("progress", "id", "commentary"), text("unknown", "next")),
  ).toBeNull();
});

test("phase belongs to the message, including chunks before and after the marker", () => {
  expect(
    response(
      text("lead", "a"),
      text("progress", "b", "commentary"),
      text(" middle", "a", "final_answer"),
      text(" end", "a"),
      text("after", "b"),
    ),
  ).toBe("lead middle end");
  expect(
    response(text("a", "id", "commentary"), text("b", "id", "final_answer")),
  ).toBeNull();
  expect(
    response(
      text("progress"),
      text("a", undefined, "final_answer"),
      text("b", undefined, "final_answer"),
      text("more progress"),
    ),
  ).toBe("ab");
  expect(
    response(
      text("one", "a", "final_answer"),
      text(" two", undefined, "final_answer"),
      text(" three", "b", "final_answer"),
    ),
  ).toBe("one two three");
});

test("ID fallback returns only the last assistant message's text blocks", () => {
  const image: ContentChunk = {
    content: { type: "image", data: "", mimeType: "image/png" },
    messageId: "image",
  };
  expect(response(text("first", "a"), text("a", "b"), text("\nb ", "b"))).toBe(
    "a\nb ",
  );
  expect(response(text("first", "a"), image)).toBeNull();
  expect(response(image, text("", "image"))).toBe("");
});

test("journal keys prefer the ACP message ID over phase metadata", () => {
  expect(messageKey(text("", "opaque", "commentary"))).toBe("id:opaque");
  expect(messageKey(text("", "", "commentary"))).toBe("phase:commentary");
  expect(messageKey(text("", ""))).toBeUndefined();
});

test("subagent chunks do not change the parent's answer", () => {
  const child = (value: string, messageId?: string): ContentChunk => ({
    ...text(value, messageId, "final_answer"),
    _meta: {
      claudeCode: { parentToolUseId: "tool" },
      codex: { phase: "final_answer" },
    },
  });
  expect(response(text("answer", "a"), child("child", "c"))).toBe("answer");
  expect(response(child("child", "c"))).toBeNull();
  expect(response(text("answer", "a"), child("child"))).toBe("answer");
});
