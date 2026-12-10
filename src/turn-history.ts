import { constants, unwatchFile, watchFile } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import type {
  DiscardReason,
  InterruptedBy,
  MessageStatus,
  SessionRecord,
  Turn,
  TurnChange,
  TurnDelta,
  TurnEvent,
  TurnMessage,
  TurnsSnapshot,
} from "./contract.ts";
import { taubeHome } from "./home.ts";
import { uuidPattern } from "./session-channel.ts";
import {
  isActive,
  isTerminal,
  readCurrentSession,
  sessionRecordPath,
} from "./sessions.ts";

function invalidRecord(): never {
  // JSON.parse diagnostics can quote the private prompt or response.
  throw new Error("Invalid record in the selected turn journal.");
}

type TurnResult = {
  turnNumber: number;
  source: "final" | "transcript";
  text: string;
};

function projectEvent(event: TurnEvent, finishedAt: string | null): TurnEvent {
  return event.type === "permission" && event.outcome === "pending"
    ? {
        ...event,
        outcome: "cancelled",
        decidedBy: "runner",
        decidedAt: finishedAt,
      }
    : event;
}

type JournalEntry = Record<string, unknown>;

function validCaller(caller: unknown) {
  if (caller === undefined) return true;
  const fields = caller as Record<string, unknown> | null;
  return (
    typeof fields?.host === "string" &&
    typeof fields.conversationId === "string"
  );
}

function interruptedBy(value: unknown): InterruptedBy {
  const fields = value as Record<string, unknown> | null;
  if (
    typeof fields?.messageId !== "string" ||
    !uuidPattern.test(fields.messageId) ||
    (fields.dispatcher !== null && typeof fields.dispatcher !== "string") ||
    typeof fields.at !== "string" ||
    (fields.outcome !== "redirected" && fields.outcome !== "forced_stop") ||
    !validCaller(fields.caller)
  )
    invalidRecord();
  return fields as InterruptedBy;
}

const turnEntryTypes = [
  "text",
  "tool",
  "permission",
  "selection",
  "omitted",
  "end",
];

class TurnJournal {
  deltas?: TurnChange[];
  private readonly turns: Turn[] = [];
  private runEvents: TurnEvent[] = [];
  private indices = new Map<string, number>();
  private continuingText = false;
  private messageInfo = new Map<
    string,
    {
      prompt?: string;
      queuedAt?: string;
      reason?: DiscardReason;
      promptDelivered?: boolean | null;
    }
  >();
  private messageKey?: string;
  private openingRequest: unknown;
  private openingRecorded = false;
  private openingDelivery: boolean | null = null;
  private lastTurn?: Turn;
  // Insertion order is queue order. Only an observed turn start assigns a number.
  private readonly messages = new Map<string, number | null | "discarded">();
  private inFlight?: string;
  available = false;
  private offset = 0;
  private partial: Buffer[] = [];
  private inode?: number;
  private decoder = new TextDecoder("utf-8", { fatal: true });

  private readonly view: "history" | "response" | "finalResponse";

  constructor(view: "history" | "response" | "finalResponse" = "history") {
    this.view = view;
  }

  private apply(line: Buffer) {
    let entry: JournalEntry | null;
    try {
      entry = JSON.parse(this.decoder.decode(line));
    } catch {
      invalidRecord();
    }
    if (entry?.type === "queued") return this.applyQueued(entry);
    if (entry?.type === "delivery") return this.applyDelivery(entry);
    if (entry?.type === "sending") return this.applySending(entry);
    if (entry?.type === "discarded") return this.applyDiscarded(entry);
    if (entry?.type === "start") return this.applyStart(entry);
    if (!entry || typeof entry.type !== "string") invalidRecord();
    if (!turnEntryTypes.includes(entry.type)) return false;
    return this.applyTurnEntry(entry);
  }

  private applyTurnEntry(entry: JournalEntry) {
    const last = this.lastTurn;
    const run = entry.number === 0 && !last && entry.type !== "end";
    if (!run && (last?.status !== "running" || entry.number !== last.number))
      invalidRecord();
    if (entry.type === "omitted") return this.applyOmitted(last);
    if (
      entry.type === "tool" ||
      entry.type === "permission" ||
      entry.type === "selection"
    )
      return this.applyEvent(entry, last);
    if (entry.type === "text" && typeof entry.text === "string")
      return this.applyText(entry, entry.text, last);
    return this.applyEnd(entry, last);
  }

  private applyDelivery({
    messageId,
    promptDelivered,
    requestId,
  }: JournalEntry) {
    if (typeof promptDelivered !== "boolean" && promptDelivered !== null)
      invalidRecord();
    if (messageId === undefined) {
      this.openingRequest = requestId;
      this.openingRecorded = true;
      this.openingDelivery = promptDelivered;
      return true;
    }
    if (typeof messageId !== "string" || !this.messages.has(messageId))
      invalidRecord();
    this.messageInfo.set(messageId, {
      ...this.messageInfo.get(messageId),
      promptDelivered,
    });
    if (this.lastTurn?.messageId === messageId) {
      this.lastTurn.promptDelivered = promptDelivered;
      this.deltas?.push({
        type: "turn_update",
        turn: this.lastTurn.number,
        fields: { promptDelivered },
      });
    }
    this.emitMessage(messageId);
    return true;
  }

  openingEvidence(requestId: string) {
    if (this.openingRecorded && this.openingRequest !== requestId)
      throw Error("Turn journal request identity mismatch.");
    return {
      delivery: this.openingDelivery,
      ambiguous: this.openingRecorded && this.openingDelivery === null,
      reply: undefined,
    };
  }

  attemptTurn(session: SessionRecord, request: string, messageId?: string) {
    if (!messageId) this.openingEvidence(request);
    if (messageId && !this.messages.has(messageId))
      throw Error("Unknown queued message.");
    const message = messageId ? this.message(messageId, session) : undefined;
    const delivery = message ? message.promptDelivered : this.openingDelivery;
    const number = message ? message.turnNumber : 1;
    const exact = number ? this.exactTurn(session, number) : undefined;
    if (exact && exact.turn.messageId !== messageId)
      throw Error("Turn identity mismatch.");
    return {
      delivery,
      ambiguous: delivery == null && (this.openingRecorded || !!message),
      reply: exact?.result?.text,
    };
  }

  get openingPromptDelivered() {
    return this.openingDelivery;
  }

  private applyQueued(entry: JournalEntry) {
    const { messageId } = entry;
    if (
      typeof messageId !== "string" ||
      !uuidPattern.test(messageId) ||
      this.messages.has(messageId)
    )
      invalidRecord();
    const { prompt, queuedAt } = entry;
    if (
      (prompt !== undefined && typeof prompt !== "string") ||
      (queuedAt !== undefined && typeof queuedAt !== "string")
    )
      invalidRecord();
    this.messageInfo.set(messageId, {
      prompt,
      queuedAt,
      promptDelivered: entry.promptDelivered === false ? false : null,
    });
    this.messages.set(messageId, null);
    this.emitMessage(messageId);
    return true;
  }

  private applySending(entry: JournalEntry) {
    const { messageId } = entry;
    if (
      typeof messageId !== "string" ||
      this.messages.get(messageId) !== null ||
      this.inFlight
    )
      invalidRecord();
    this.inFlight = messageId;
    return false;
  }

  // A queued message can be discarded in flight or before it was sent.
  private applyDiscarded(entry: JournalEntry) {
    const { messageId, reason } = entry;
    if (
      typeof messageId !== "string" ||
      (this.inFlight !== messageId && this.messages.get(messageId) !== null) ||
      (reason !== undefined &&
        reason !== "interrupt" &&
        reason !== "forced_stop")
    )
      invalidRecord();
    if (reason !== undefined)
      this.messageInfo.set(messageId, {
        ...this.messageInfo.get(messageId),
        reason,
      });
    this.messages.set(messageId, "discarded");
    this.emitMessage(messageId);
    if (this.inFlight === messageId) this.inFlight = undefined;
    return true;
  }

  private applyStart(entry: JournalEntry) {
    const last = this.lastTurn;
    if (
      last?.status === "running" ||
      entry.number !== (last?.number ?? 0) + 1 ||
      typeof entry.startedAt !== "string" ||
      typeof entry.prompt !== "string"
    )
      invalidRecord();
    const { messageId } = entry;
    if (messageId !== undefined) this.startMessage(messageId, entry.number);
    this.messageKey = undefined;
    this.indices.clear();
    this.continuingText = false;
    const promptDelivered =
      messageId === undefined
        ? this.openingDelivery
        : (this.messageInfo.get(messageId)?.promptDelivered ?? null);
    this.lastTurn = {
      promptDelivered,
      firstOutputAt: null,
      omittedEvents: 0,
      number: entry.number,
      ...(messageId === undefined ? {} : { messageId }),
      startedAt: entry.startedAt,
      finishedAt: null,
      status: "running",
      stopReason: null,
      prompt: entry.prompt,
      response: "",
    };
    if (this.view === "history") this.turns.push(this.lastTurn);
    this.deltas?.push({
      type: "turn",
      turn: {
        promptDelivered,
        number: entry.number,
        startedAt: entry.startedAt,
        prompt: entry.prompt,
        messageId,
        status: "running",
      },
    });
    if (messageId !== undefined) this.emitMessage(messageId);
    return true;
  }

  private startMessage(
    messageId: unknown,
    number: number,
  ): asserts messageId is string {
    if (typeof messageId !== "string" || this.messages.get(messageId) !== null)
      invalidRecord();
    if (this.inFlight && this.inFlight !== messageId) invalidRecord();
    this.inFlight = undefined;
    this.messages.set(messageId, number);
  }

  private eventList(last: Turn | undefined) {
    if (!last) return this.runEvents;
    last.events ??= [];
    return last.events;
  }

  private markOutput(last: Turn | undefined, at: string) {
    if (last && (!last.firstOutputAt || at < last.firstOutputAt)) {
      last.firstOutputAt = at;
      this.deltas?.push({
        type: "turn_update",
        turn: last.number,
        fields: { firstOutputAt: at },
      });
    }
  }

  private applyOmitted(last: Turn | undefined) {
    this.continuingText = false;
    if (last) {
      last.omittedEvents++;
      this.deltas?.push({
        type: "turn_update",
        turn: last.number,
        fields: { omittedEvents: last.omittedEvents },
      });
    }
    return true;
  }

  private applyEvent(entry: JournalEntry, last: Turn | undefined) {
    if (this.view !== "history") return false;
    const { number, at, ...rest } = entry;
    if (typeof at !== "string") invalidRecord();
    const event = (entry.type === "tool" ? rest : { ...rest, at }) as TurnEvent;
    this.continuingText = false;
    let key: string | undefined;
    if (event.type === "tool") {
      this.markOutput(last, event.startedAt);
      key = `tool:${event.toolCallId}`;
    }
    if (event.type === "permission") key = `permission:${event.requestId}`;
    const list = this.eventList(last);
    const index = key === undefined ? undefined : this.indices.get(key);
    if (index !== undefined) list[index] = event;
    else {
      if (key !== undefined) this.indices.set(key, list.length);
      list.push(event);
    }
    this.deltas?.push({
      type: "event",
      turn: last?.number ?? null,
      index: index ?? list.length - 1,
      event,
    });
    return true;
  }

  private applyText(entry: JournalEntry, text: string, last: Turn | undefined) {
    const boundary = this.textBoundary(entry);
    if (entry.at !== undefined && typeof entry.at !== "string") invalidRecord();
    const shown =
      this.view === "history" && typeof entry.at === "string"
        ? this.appendTextEvent(entry.at, text, boundary, last)
        : { index: null, at: undefined };
    if (last && this.view !== "finalResponse")
      this.appendResponse(last, text, boundary, shown);
    return entry.at !== undefined || boundary || text.length > 0;
  }

  // A new message key separates two agent messages within one turn.
  private textBoundary({ messageKey }: JournalEntry) {
    if (messageKey !== undefined && typeof messageKey !== "string")
      invalidRecord();
    const boundary =
      messageKey !== undefined &&
      this.messageKey !== undefined &&
      this.messageKey !== messageKey;
    if (messageKey !== undefined) this.messageKey = messageKey;
    return boundary;
  }

  private appendResponse(
    last: Turn,
    text: string,
    boundary: boolean,
    shown: { index: number | null; at: string | undefined },
  ) {
    const responseAppend = (boundary ? "\n\n" : "") + text;
    last.response += responseAppend;
    if (shown.index !== null || responseAppend)
      this.deltas?.push({
        type: "text",
        turn: last.number,
        index: shown.index,
        at: shown.at,
        append: shown.index === null ? undefined : text,
        responseAppend,
      });
  }

  private appendTextEvent(
    at: string,
    text: string,
    boundary: boolean,
    last: Turn | undefined,
  ): { index: number; at: string | undefined } {
    this.markOutput(last, at);
    const list = this.eventList(last);
    const previous = list.at(-1);
    let startedAt: string | undefined;
    if (this.continuingText && !boundary && previous?.type === "text")
      list[list.length - 1] = { ...previous, text: previous.text + text };
    else {
      startedAt = at;
      list.push({ type: "text", at, text });
    }
    const index = list.length - 1;
    if (!last)
      this.deltas?.push({
        type: "event",
        turn: null,
        index,
        event: list[index],
      });
    this.continuingText = true;
    return { index, at: startedAt };
  }

  private applyEnd(entry: JournalEntry, last: Turn | undefined) {
    if (
      !last ||
      entry.type !== "end" ||
      !(
        entry.status === "completed" ||
        entry.status === "failed" ||
        entry.status === "interrupted"
      ) ||
      typeof entry.finishedAt !== "string" ||
      !(entry.stopReason === null || typeof entry.stopReason === "string")
    )
      invalidRecord();
    last.status = entry.status;
    last.finishedAt = entry.finishedAt;
    last.stopReason = entry.stopReason;
    if (entry.reportedModel !== undefined) {
      if (typeof entry.reportedModel !== "string") invalidRecord();
      last.reportedModel = entry.reportedModel;
    }
    if (entry.finalResponse !== undefined) {
      if (
        typeof entry.finalResponse !== "string" ||
        entry.status !== "completed" ||
        entry.stopReason !== "end_turn"
      )
        invalidRecord();
      last.finalResponse = entry.finalResponse;
    }
    if (entry.interruptedBy !== undefined) {
      if (entry.status !== "interrupted") invalidRecord();
      last.interruptedBy = interruptedBy(entry.interruptedBy);
    }
    this.emitTurnEnd(last);
    return true;
  }

  private emitCancellations(
    turn: number | null,
    events: TurnEvent[] | undefined,
    finishedAt: string | null,
  ) {
    if (!this.deltas) return;
    events?.forEach((event, index) => {
      const projected = projectEvent(event, finishedAt);
      if (projected !== event)
        this.deltas?.push({ type: "event", turn, index, event: projected });
    });
  }

  private emitTurnEnd(turn: Turn) {
    if (!this.deltas) return;
    const {
      number,
      status,
      finishedAt,
      stopReason,
      reportedModel,
      finalResponse,
      interruptedBy,
    } = turn;
    this.emitCancellations(number, turn.events, finishedAt);
    this.deltas.push({
      type: "turn_end",
      turn: number,
      status,
      finishedAt,
      stopReason,
      reportedModel,
      finalResponse,
      interruptedBy,
    });
  }

  message(
    messageId: string,
    session: Pick<SessionRecord, "status" | "finishedAt" | "failure">,
  ): TurnMessage {
    const number = this.messages.get(messageId);
    let status: MessageStatus = "queued";
    if (typeof number === "number") status = "delivered";
    else if (number === "discarded") status = "discarded";
    else if (
      session.status === "interrupted" &&
      (session.finishedAt === null || session.failure?.code === "owner_lost") &&
      messageId === this.inFlight
    )
      status = "unknown";
    else if (isTerminal(session.status)) status = "discarded";
    return {
      ...this.messageInfo.get(messageId),
      messageId,
      status,
      turnNumber: typeof number === "number" ? number : null,
    };
  }

  private emitMessage(messageId: string) {
    this.deltas?.push({
      type: "message",
      message: this.message(messageId, { status: "running", finishedAt: null }),
    });
  }

  projectTerminal(session: SessionRecord) {
    const last = this.lastTurn;
    if (last?.status === "running")
      this.emitTurnEnd({
        ...last,
        status: session.status,
        finishedAt: session.finishedAt,
      });
    this.emitCancellations(null, this.runEvents, session.finishedAt);
    for (const [id, number] of this.messages) {
      if (number === null)
        this.deltas?.push({
          type: "message",
          message: this.message(id, session),
        });
    }
  }

  latestNumber() {
    return this.lastTurn?.number ?? null;
  }

  latestResponse() {
    if (this.partial.length) invalidRecord();
    return this.lastTurn?.response ?? null;
  }

  latestResult(): TurnResult | null {
    const turn = this.lastTurn;
    if (
      this.partial.length ||
      turn?.status !== "completed" ||
      turn.stopReason !== "end_turn"
    )
      return null;
    if (turn.finalResponse !== undefined)
      return {
        turnNumber: turn.number,
        source: "final",
        text: turn.finalResponse,
      };
    return turn.response
      ? { turnNumber: turn.number, source: "transcript", text: turn.response }
      : null;
  }

  permission(requestId: string) {
    const lists = [this.runEvents, ...this.turns.map((t) => t.events ?? [])];
    for (const event of lists.flat())
      if (event.type === "permission" && event.requestId === requestId)
        return event;
  }

  // Turn N as the snapshot shows it, with its result when it completed.
  exactTurn(session: SessionRecord, number: number) {
    // A partial line can only end a turn that is still running; a fully
    // parsed terminal turn stays valid.
    const parsed = this.turns.find((t) => t.number === number);
    if (!parsed || (this.partial.length && parsed.status === "running")) return;
    const turn = this.snapshot(session).turns.find((t) => t.number === number);
    if (!turn) return;
    const completed =
      turn.status === "completed" && turn.stopReason === "end_turn";
    let result: TurnResult | null = null;
    if (completed && turn.finalResponse !== undefined)
      result = {
        turnNumber: number,
        source: "final",
        text: turn.finalResponse,
      };
    else if (completed && turn.response)
      result = {
        turnNumber: number,
        source: "transcript",
        text: turn.response,
      };
    return { turn, result };
  }

  latestFinalResponse() {
    // An unfinished line may start the next turn. Do not select its predecessor.
    if (this.partial.length) return null;
    return this.lastTurn?.finalResponse ?? null;
  }

  private consume(bytes: Buffer) {
    let start = 0;
    let changed = false;
    for (
      let end = bytes.indexOf(10);
      end !== -1;
      end = bytes.indexOf(10, start)
    ) {
      const fragment = bytes.subarray(start, end);
      const line = this.partial.length
        ? Buffer.concat([...this.partial, fragment])
        : fragment;
      this.partial = [];
      if (this.apply(line)) changed = true;
      start = end + 1;
    }
    if (start < bytes.length) this.partial.push(bytes.subarray(start));
    return changed;
  }

  async drain(path: string) {
    let file: FileHandle;
    try {
      file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (!this.available && (error as NodeJS.ErrnoException).code === "ENOENT")
        return false;
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile())
        throw new Error("The selected turn journal must be a regular file.");
      if (
        (this.available && this.inode !== stat.ino) ||
        stat.size < this.offset
      )
        throw new Error("The selected turn journal was replaced or truncated.");
      let changed = !this.available;
      this.available = true;
      this.inode = stat.ino;
      while (this.offset < stat.size) {
        const buffer = Buffer.allocUnsafe(
          Math.min(64 * 1024, stat.size - this.offset),
        );
        const { bytesRead } = await file.read(
          buffer,
          0,
          buffer.length,
          this.offset,
        );
        if (!bytesRead)
          throw new Error(
            "The selected turn journal was truncated while reading.",
          );
        this.offset += bytesRead;
        if (this.consume(buffer.subarray(0, bytesRead))) changed = true;
      }
      return changed;
    } finally {
      await file.close();
    }
  }

  snapshot(session: SessionRecord): TurnsSnapshot {
    const turns = this.turns.map((turn) => ({ ...turn }));
    const last = turns.at(-1);
    if (last?.status === "running" && isTerminal(session.status)) {
      last.status = session.status;
      last.finishedAt = session.finishedAt;
    }
    const project = (events: TurnEvent[], finishedAt: string | null) =>
      events.map((event) => projectEvent(event, finishedAt));
    for (const turn of turns)
      if (turn.events)
        turn.events =
          turn.status === "running"
            ? [...turn.events]
            : project(turn.events, turn.finishedAt);
    const messages = Array.from(this.messages.keys(), (id) =>
      this.message(id, session),
    );
    return {
      sessionId: session.id,
      ...(session.permissionPending
        ? { permissionPending: true as const }
        : {}),
      available: this.available,
      turns,
      ...(this.runEvents.length
        ? {
            runEvents: isActive(session.status)
              ? [...this.runEvents]
              : project(this.runEvents, session.finishedAt),
          }
        : {}),
      ...(messages.length ? { messages } : {}),
    };
  }
}

function journalPath(id: string) {
  if (!uuidPattern.test(id)) throw new Error("Expected a Taube session ID.");
  return join(taubeHome(), "turns", `${id}.ndjson`);
}

export async function readAttemptDelivery(id: string, request: string) {
  const journal = new TurnJournal("finalResponse");
  await journal.drain(journalPath(id));
  return journal.openingEvidence(request);
}

export async function readAttemptTurn(
  session: SessionRecord,
  request: string,
  messageId?: string,
) {
  const journal = new TurnJournal();
  await journal.drain(journalPath(session.id));
  return journal.attemptTurn(session, request, messageId);
}

export async function readOpeningDelivery(id: string) {
  if (!uuidPattern.test(id)) return null;
  const journal = new TurnJournal("finalResponse");
  await journal.drain(journalPath(id));
  return journal.openingPromptDelivered;
}

export async function readLatestTurnText(
  id: string,
  full: boolean,
  final: boolean,
  result = false,
) {
  const journal = new TurnJournal(
    full || result ? "response" : "finalResponse",
  );
  await journal.drain(journalPath(id));
  return {
    turnNumber: journal.latestNumber(),
    ...(full ? { response: journal.latestResponse() } : {}),
    ...(final ? { finalResponse: journal.latestFinalResponse() } : {}),
    ...(result ? { result: journal.latestResult() } : {}),
  };
}

export async function readExactTurn(session: SessionRecord, number: number) {
  const journal = new TurnJournal();
  await journal.drain(journalPath(session.id));
  return journal.exactTurn(session, number);
}

export async function readPermission(
  session: Pick<SessionRecord, "id">,
  requestId: string,
) {
  const journal = new TurnJournal();
  await journal.drain(journalPath(session.id));
  return journal.permission(requestId);
}

export async function readLatestResponse(id: string) {
  return (await readLatestTurnText(id, true, false)).response ?? null;
}

export async function readLatestFinalResponse(
  session: string | Pick<SessionRecord, "id">,
) {
  const id = typeof session === "string" ? session : session.id;
  return (await readLatestTurnText(id, false, true)).finalResponse ?? null;
}

type HistoryOptions = {
  watch: boolean;
  signal: AbortSignal;
  matchesCaller?: (session: SessionRecord) => boolean;
};

async function* observeHistory(
  selected: SessionRecord,
  options: HistoryOptions,
) {
  const path = journalPath(selected.id);
  const journal = new TurnJournal();
  const { signal } = options;
  if (signal.aborted) return;
  if (!options.watch || isTerminal(selected.status)) {
    await journal.drain(path);
    yield { journal, session: selected };
    return;
  }

  yield* watchHistory(selected, journal, path, options);
}

async function* watchHistory(
  selected: SessionRecord,
  journal: TurnJournal,
  path: string,
  options: HistoryOptions,
) {
  const { signal } = options;
  let pending = true;
  const metadata = sessionRecordPath(selected);
  let checkSession = true;
  let resume: (() => void) | undefined;
  function wake() {
    pending = true;
    resume?.();
  }
  async function refresh(session: SessionRecord) {
    if (!checkSession) return session;
    checkSession = false;
    const current = await readCurrentSession(metadata);
    if (
      current.id !== selected.id ||
      current.dispatcher !== selected.dispatcher ||
      options.matchesCaller?.(current) === false
    )
      throw new Error("The selected session record changed identity.");
    return current;
  }
  // watchFile subscribes to this exact path even before its parent exists.
  watchFile(path, { interval: 100 }, wake);
  const reconcile = setInterval(() => {
    checkSession = true;
    wake();
  }, 1000);
  signal.addEventListener("abort", wake);
  try {
    let first = true;
    let session = selected;
    while (!signal.aborted) {
      if (!pending)
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      resume = undefined;
      if (signal.aborted) return;
      pending = false;
      const permissionPending = session.permissionPending;
      session = await refresh(session);
      // The writer flushes the journal before publishing terminal metadata.
      const changed = await journal.drain(path);
      if (signal.aborted) return;
      const terminal = isTerminal(session.status);
      if (
        first ||
        changed ||
        terminal ||
        permissionPending !== session.permissionPending
      ) {
        yield { journal, session };
      }
      if (terminal) return;
      first = false;
    }
  } finally {
    clearInterval(reconcile);
    unwatchFile(path, wake);
    signal.removeEventListener("abort", wake);
  }
}

type WatchOptions = Parameters<typeof observeHistory>[1];

export async function* turnHistory(
  selected: SessionRecord,
  options: WatchOptions,
): AsyncGenerator<TurnsSnapshot, void> {
  let printed: string | undefined;
  for await (const { journal, session } of observeHistory(selected, options)) {
    const snapshot = journal.snapshot(session);
    if (!options.watch || isTerminal(selected.status)) {
      yield snapshot;
      return;
    }
    const serialized = JSON.stringify(snapshot);
    if (serialized !== printed) yield snapshot;
    printed = serialized;
  }
}

function sessionChanged(
  available: boolean | undefined,
  pending: boolean | undefined,
  current: boolean,
  session: SessionRecord,
) {
  return (
    available !== undefined &&
    (available !== current || pending !== session.permissionPending)
  );
}

export async function* turnDeltas(
  selected: SessionRecord,
  options: WatchOptions,
): AsyncGenerator<TurnDelta, void> {
  let seq = 0;
  let available: boolean | undefined;
  let pending: boolean | undefined;
  for await (const { journal, session } of observeHistory(selected, options)) {
    const terminal = isTerminal(session.status);
    if (!journal.deltas) {
      yield { type: "snapshot", seq: seq++, ...journal.snapshot(session) };
    } else {
      if (terminal) journal.projectTerminal(session);
      for (const delta of journal.deltas) yield { ...delta, seq: seq++ };
    }
    if (
      terminal ||
      sessionChanged(available, pending, journal.available, session)
    ) {
      yield {
        type: "session",
        seq: seq++,
        status: session.status,
        available: journal.available,
        ...(session.permissionPending
          ? { permissionPending: true as const }
          : {}),
      };
    }
    available = journal.available;
    pending = session.permissionPending;
    journal.deltas = [];
  }
}
