import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { taubeHome } from "./home.ts";

import type { Observation, ToolEvent, TurnEvent } from "./turn-events.ts";

type Status = "completed" | "failed" | "interrupted";
const textFlushMs = 20;
const highWaterMark = 64 * 1024;
type Entry =
  | (Exclude<TurnEvent, { type: "text" }> & { number: number; at: string })
  | { type: "omitted"; number: number }
  | {
      type: "queued" | "sending" | "discarded";
      messageId: string;
      prompt?: string;
      queuedAt?: string;
    }
  | {
      type: "start";
      number: number;
      startedAt: string;
      prompt: string;
      messageId?: string;
    }
  | {
      type: "text";
      number: number;
      text: string;
      at: string;
      messageKey?: string;
    }
  | {
      type: "end";
      number: number;
      finishedAt: string;
      status: Status;
      stopReason: string | null;
      reportedModel?: string;
      finalResponse?: string;
    };

export async function openTurnJournal(id: string) {
  if (
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(
      id,
    )
  )
    throw new Error("Expected a Taube session ID.");
  const directory = join(taubeHome(), "turns");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  )
    throw new Error(
      "The turn journal directory must be private to the current user.",
    );
  const file = await open(join(directory, `${id}.ndjson`), "ax", 0o600);
  let number = 0;
  const calls = new Map<string, ToolEvent>();
  const omitted = new Set<string>();
  let active = false;
  let closed = false;
  let stopReason: string | null = null;
  let finalResponse: string | undefined;
  let reportedModel: string | undefined;
  let queued: Entry[] = [];
  let queuedChars = 0;
  let pending: Promise<void> | undefined;
  function enqueue(entry: Entry) {
    if (entry.type === "text") queuedChars += entry.text.length;
    const last = queued.at(-1);
    if (
      entry.type === "text" &&
      last?.type === "text" &&
      last.number === entry.number &&
      last.messageKey === entry.messageKey
    )
      last.text += entry.text;
    else queued.push(entry);
    // Give small streamed chunks a fixed window to accumulate. An idle
    // adapter's last chunk is flushed without waiting for another update.
    pending ??= (
      entry.type === "text" ? delay(textFlushMs) : Promise.resolve()
    ).then(async () => {
      while (queued.length) {
        const batch = queued;
        queued = [];
        queuedChars = 0;
        await file.appendFile(
          `${batch.map((item) => JSON.stringify(item)).join("\n")}\n`,
        );
        if (
          batch.some(
            (item) => item.type === "queued" || item.type === "sending",
          )
        )
          await file.sync();
      }
      pending = undefined;
    });
    return pending;
  }
  function checkActive() {
    if (closed || !active) throw new Error("No active journal turn.");
  }
  function end(status: Status) {
    checkActive();
    active = false;
    if (status !== "completed" || stopReason !== "end_turn") {
      finalResponse = undefined;
      reportedModel = undefined;
    }
    return enqueue({
      type: "end",
      number,
      finishedAt: new Date().toISOString(),
      status,
      stopReason,
      finalResponse,
      reportedModel,
    });
  }
  return {
    get reportedModel() {
      return active ? undefined : reportedModel;
    },
    get finalResponse() {
      return active ? undefined : finalResponse;
    },
    get backpressure() {
      return queuedChars >= highWaterMark ? pending : undefined;
    },
    queue(
      messageId: string,
      prompt?: string,
      queuedAt = new Date().toISOString(),
    ) {
      if (closed) throw new Error("Turn journal is already closed.");
      return enqueue({ type: "queued", messageId, prompt, queuedAt });
    },
    sending(messageId: string) {
      if (closed) throw new Error("Turn journal is already closed.");
      return enqueue({ type: "sending", messageId });
    },
    discard(messageId: string) {
      if (closed) throw new Error("Turn journal is already closed.");
      return enqueue({ type: "discarded", messageId });
    },
    start(
      prompt: string,
      messageId?: string,
      startedAt = new Date().toISOString(),
    ) {
      if (closed || active) throw new Error("Cannot start a journal turn.");
      active = true;
      number++;
      calls.clear();
      omitted.clear();
      stopReason = null;
      reportedModel = undefined;
      finalResponse = undefined;
      return enqueue({
        type: "start",
        number,
        startedAt,
        prompt,
        messageId,
      });
    },
    text(text: string, messageKey?: string, at = new Date().toISOString()) {
      checkActive();
      return enqueue({ type: "text", number, at, text, messageKey });
    },
    observe(event: Observation) {
      if (closed || (!active && number !== 0))
        throw new Error("Cannot write an event outside its turn.");
      if (event.type !== "tool") return enqueue({ ...event, number });
      const previous = calls.get(event.toolCallId);
      if (!previous && !event.initial) return;
      const status = event.status ?? previous?.status ?? "pending";
      if (previous?.status === status) return;
      if (number !== 0 && !previous && calls.size >= 1000) {
        if (omitted.has(event.toolCallId)) return;
        omitted.add(event.toolCallId);
        return enqueue({ type: "omitted", number });
      }
      const tool: ToolEvent = {
        ...(previous ?? {
          type: "tool",
          toolCallId: event.toolCallId,
          kind: event.kind,
          title: event.title,
          toolName: event.toolName,
          startedAt: event.at,
        }),
        status,
        finishedAt:
          status === "completed" || status === "failed" ? event.at : null,
      };
      calls.set(tool.toolCallId, tool);
      return enqueue({ ...tool, number, at: event.at });
    },
    // Permission denial or a process failure can override a normal ACP stop.
    setStopReason(
      reason: string | null,
      response: string | null = null,
      model?: string,
    ) {
      checkActive();
      stopReason = reason;
      reportedModel = model;
      finalResponse = response ?? undefined;
    },
    end,
    async close(status: Status) {
      if (closed) throw new Error("Turn journal is already closed.");
      if (active) end(status);
      closed = true;
      try {
        await pending;
      } finally {
        await file.close();
      }
    },
  };
}
