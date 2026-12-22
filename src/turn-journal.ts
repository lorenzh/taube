import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CallerEvent,
  DiscardReason,
  InterruptedBy,
  ToolEvent,
  TurnEvent,
} from "./contract.ts";
import { taubeHome } from "./home.ts";

import { UsageModels } from "./reported-model.ts";
import type { CallerQuestionAnswer } from "./sessions/question.ts";
import {
  finishedAt,
  rememberOmission,
  toolChange,
  toolRetitle,
} from "./tool-scope.ts";
import type { Observation } from "./turn-events.ts";

type Status = "completed" | "failed" | "interrupted";
const textFlushMs = 20;
const highWaterMark = 64 * 1024;
type Entry =
  | (Exclude<TurnEvent, { type: "text" }> & { number: number; at: string })
  | {
      type: "delivery";
      requestId?: string;
      messageId?: string;
      promptDelivered: boolean | null;
    }
  | { type: "omitted"; number: number; count: number }
  | {
      type: "queued" | "sending" | "discarded";
      messageId: string;
      answersQuestionId?: string;
      answerEvent?: Extract<CallerEvent, { type: "question_answered" }> & {
        seq: number;
      };
      answer?: CallerQuestionAnswer;
      prompt?: string;
      queuedAt?: string;
      promptDelivered?: false;
      reason?: DiscardReason;
    }
  | {
      type: "start";
      number: number;
      startedAt: string;
      prompt: string;
      messageId?: string;
      answersQuestionId?: string;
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
      interruptedBy?: InterruptedBy;
    };
type EndEntry = Extract<Entry, { type: "end" }>;

type JournalFile = Awaited<ReturnType<typeof open>>;

function activityTime(event: Observation) {
  if (event.type === "text" && event.text.length > 0) return event.at;
  if (event.type === "permission") return event.decidedAt ?? event.at;
}

async function writeBatch(file: JournalFile, batch: Entry[]) {
  let lines = "";
  for (const item of batch) {
    if (item.type === "omitted") lines = await writeOmitted(file, item, lines);
    else lines += `${JSON.stringify(item)}\n`;
    if (lines.length >= highWaterMark) {
      await file.appendFile(lines);
      lines = "";
    }
  }
  if (lines) await file.appendFile(lines);
  if (
    batch.some(
      (item) =>
        item.type === "queued" ||
        item.type === "sending" ||
        item.type === "delivery" ||
        item.type === "end" ||
        "seq" in item,
    )
  )
    await file.sync();
}

async function writeOmitted(
  file: JournalFile,
  item: Extract<Entry, { type: "omitted" }>,
  lines: string,
) {
  const line = `${JSON.stringify({ type: "omitted", number: item.number })}\n`;
  if (lines.length + item.count * line.length > highWaterMark && lines) {
    await file.appendFile(lines);
    lines = "";
  }
  const batchSize = Math.floor(highWaterMark / line.length);
  let remaining = item.count;
  while (remaining > batchSize) {
    await file.appendFile(line.repeat(batchSize));
    remaining -= batchSize;
  }
  return lines + line.repeat(remaining);
}

export async function openTurnJournal(id: string, requestId?: string) {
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
  let callerSeq = 0;
  const calls = new Map<string, ToolEvent>();
  // The latest kind an admitted call reported. `calls` keeps the first one.
  const kinds = new Map<string, ToolEvent["kind"]>();
  const omitted = new Set<string>();
  let active = false;
  let closed = false;
  let stopReason: string | null = null;
  let finalResponse: string | undefined;
  let interruptedBy: InterruptedBy | undefined;
  const usageModels = new UsageModels();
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
        await writeBatch(file, batch);
      }
      pending = undefined;
    });
    return pending;
  }
  function checkScope() {
    if (closed || (!active && number !== 0))
      throw new Error("Cannot write an event outside its turn.");
  }
  function omit(count: number) {
    checkScope();
    return enqueue({ type: "omitted", number, count });
  }
  function checkActive() {
    if (closed || !active) throw new Error("No active journal turn.");
  }
  function endEntry(status: Status): EndEntry {
    checkActive();
    active = false;
    if (status !== "completed" || stopReason !== "end_turn")
      finalResponse = undefined;

    const interruption = interruptedBy;
    interruptedBy = undefined;
    return {
      type: "end",
      number,
      finishedAt: new Date().toISOString(),
      status,
      stopReason,
      finalResponse,
      reportedModel: usageModels.report().reportedModel,
      interruptedBy: interruption,
    };
  }
  function end(status: Status) {
    return enqueue(endEntry(status));
  }
  // An interrupted turn whose end waits until its handoff settles.
  let held: EndEntry | undefined;
  function settleHeld(by?: InterruptedBy) {
    const entry = held;
    held = undefined;
    if (!entry) return Promise.resolve();
    return enqueue({ ...entry, ...(by && { interruptedBy: by }) });
  }
  return {
    usageModels,
    get activeTurn() {
      return active ? number : null;
    },
    get finalResponse() {
      return active ? undefined : finalResponse;
    },
    get backpressure() {
      return queuedChars >= highWaterMark ? pending : undefined;
    },
    delivery(value: boolean | null, messageId?: string) {
      if (closed) throw new Error("Turn journal is already closed.");
      return enqueue({
        type: "delivery",
        requestId: messageId === undefined ? requestId : undefined,
        messageId,
        promptDelivered: value,
      });
    },
    queue(
      messageId: string,
      prompt?: string,
      queuedAt = new Date().toISOString(),
      answersQuestionId?: string,
    ) {
      if (closed) throw new Error("Turn journal is already closed.");
      return enqueue({
        type: "queued",
        messageId,
        prompt,
        queuedAt,
        answersQuestionId,
        promptDelivered: false,
      });
    },
    answerToolResult(answer: CallerQuestionAnswer, originatingTurn: number) {
      if (closed) throw new Error("Cannot commit a caller answer.");
      const seq = ++callerSeq;
      return enqueue({
        type: "question_answered",
        number: active ? number : 0,
        at: answer.at,
        questionId: answer.questionId,
        originatingTurn,
        delivery: answer.delivery,
        autoApplied: answer.autoApplied,
        seq,
        answer,
      } as Entry).then(() => seq);
    },
    queueAnswer(
      answer: CallerQuestionAnswer,
      originatingTurn: number,
      queuedAt: string,
    ) {
      if (closed || !answer.messageId)
        throw new Error("Cannot queue a caller answer.");
      const seq = ++callerSeq;
      const answerEvent = {
        type: "question_answered" as const,
        seq,
        originatingTurn,
        at: answer.at,
        questionId: answer.questionId,
        delivery: answer.delivery,
        autoApplied: answer.autoApplied,
      };
      return enqueue({
        type: "queued",
        messageId: answer.messageId,
        prompt: "Caller answer",
        queuedAt,
        answersQuestionId: answer.questionId,
        promptDelivered: false,
        answerEvent,
        answer,
      }).then(() => seq);
    },
    sending(messageId: string) {
      if (closed) throw new Error("Turn journal is already closed.");
      return enqueue({ type: "sending", messageId });
    },
    discard(messageId: string, reason?: DiscardReason) {
      if (closed) throw new Error("Turn journal is already closed.");
      return enqueue({ type: "discarded", messageId, reason });
    },
    // Marks the active turn as ended by an interrupt.
    interrupt(by: InterruptedBy) {
      checkActive();
      interruptedBy = by;
    },
    // Captures the interrupted end of the active turn with its timestamp and
    // model evidence. settleHeld writes it once, with or without a link.
    hold() {
      held = endEntry("interrupted");
      return { number: held.number, finishedAt: held.finishedAt };
    },
    settleHeld,
    // The number of the latest started turn.
    get lastTurn() {
      return number;
    },
    start(
      prompt: string,
      messageId?: string,
      startedAt = new Date().toISOString(),
      answersQuestionId?: string,
    ) {
      if (closed || active || held)
        throw new Error("Cannot start a journal turn.");
      active = true;
      number++;
      calls.clear();
      kinds.clear();
      omitted.clear();
      stopReason = null;
      finalResponse = undefined;
      interruptedBy = undefined;
      return enqueue({
        type: "start",
        number,
        startedAt,
        answersQuestionId,
        prompt,
        messageId,
      });
    },
    text(text: string, messageKey?: string, at = new Date().toISOString()) {
      checkActive();
      return enqueue({ type: "text", number, at, text, messageKey });
    },
    get queuedEntries() {
      return queued.length;
    },
    rememberOmission(id: string) {
      rememberOmission(omitted, id);
    },
    omit,
    // The latest kind of a call this turn admitted, for refinements that
    // omit it.
    toolKind(toolCallId: string) {
      return kinds.get(toolCallId);
    },
    rememberKind(toolCallId: string, kind: ToolEvent["kind"]) {
      if (calls.has(toolCallId)) kinds.set(toolCallId, kind);
    },
    admitQuestion(
      question: import("./sessions/question.ts").CallerQuestion,
      originatingTurn: number,
    ) {
      if (closed) throw new Error("Turn journal is already closed.");
      const seq = ++callerSeq;
      return enqueue({
        type: "question_asked",
        questionId: question.id,
        at: question.at,
        originatingTurn,
        number: active ? number : 0,
        seq,
        question,
      } as Entry).then(() => seq);
    },
    callerEvent(event: CallerEvent) {
      if (closed) throw new Error("Turn journal is already closed.");
      const seq = ++callerSeq;
      return enqueue({ ...event, seq, number: active ? number : 0 }).then(
        () => seq,
      );
    },
    observe(event: Observation) {
      checkScope();
      if (event.type !== "tool")
        return {
          write: enqueue({ ...event, number }),
          firstOutput: event.type === "text",
          activityAt: activityTime(event),
        };
      const previous = calls.get(event.toolCallId);
      const change = toolChange(event, previous?.status, calls.size, omitted);
      const title = toolRetitle(event, previous?.title);
      if (change === "omitted")
        return { write: omit(1), firstOutput: false, activityAt: undefined };
      if (previous || change) kinds.set(event.toolCallId, event.kind);
      if (change === undefined && title === undefined) return;
      const status = change ?? previous?.status ?? "pending";
      const tool: ToolEvent = {
        ...(previous ?? {
          type: "tool",
          toolCallId: event.toolCallId,
          kind: event.kind,
          title: event.title,
          toolName: event.toolName,
          startedAt: event.at,
        }),
        ...(title === undefined ? {} : { title }),
        status,
        finishedAt: finishedAt(change, previous, event.at),
      };
      calls.set(tool.toolCallId, tool);
      return {
        write: enqueue({ ...tool, number, at: event.at }),
        firstOutput: event.initial,
        activityAt: event.at,
      };
    },
    // Permission denial or a process failure can override a normal ACP stop.
    setStopReason(reason: string | null, response: string | null = null) {
      checkActive();
      stopReason = reason;
      finalResponse = response ?? undefined;
    },
    end,
    async close(status: Status) {
      if (closed) throw new Error("Turn journal is already closed.");
      void settleHeld();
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
