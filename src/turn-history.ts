import { constants, unwatchFile, watchFile } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";
import { uuidPattern } from "./session-channel.ts";
import {
  readCurrentSession,
  type SessionRecord,
  sessionRecordPath,
} from "./sessions.ts";

import type { TurnEvent } from "./turn-events.ts";

type Turn = {
  firstOutputAt: string | null;
  omittedEvents: number;
  events?: TurnEvent[];
  number: number;
  messageId?: string;
  startedAt: string;
  finishedAt: string | null;
  status: SessionRecord["status"];
  stopReason: string | null;
  prompt: string;
  response: string;
  finalResponse?: string;
  reportedModel?: string;
};

function invalidRecord(): never {
  // JSON.parse diagnostics can quote the private prompt or response.
  throw new Error("Invalid record in the selected turn journal.");
}

type TurnResult = { source: "final" | "transcript"; text: string };

class TurnJournal {
  private readonly turns: Turn[] = [];
  private runEvents: TurnEvent[] = [];
  private indices = new Map<string, number>();
  private continuingText = false;
  private messageInfo = new Map<
    string,
    { prompt?: string; queuedAt?: string }
  >();
  private messageKey?: string;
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
    let entry: Record<string, unknown> | null;
    try {
      entry = JSON.parse(this.decoder.decode(line));
    } catch {
      invalidRecord();
    }
    const last = this.lastTurn;
    if (entry?.type === "queued") {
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
      this.messageInfo.set(messageId, { prompt, queuedAt });
      this.messages.set(messageId, null);
      return true;
    }
    if (entry?.type === "sending") {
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
    if (entry?.type === "discarded") {
      const { messageId } = entry;
      if (typeof messageId !== "string" || this.inFlight !== messageId)
        invalidRecord();
      this.messages.set(messageId, "discarded");
      this.inFlight = undefined;
      return true;
    }
    if (entry?.type === "start") {
      if (
        last?.status === "running" ||
        entry.number !== (last?.number ?? 0) + 1 ||
        typeof entry.startedAt !== "string" ||
        typeof entry.prompt !== "string"
      )
        invalidRecord();
      const { messageId } = entry;
      if (messageId !== undefined) {
        if (
          typeof messageId !== "string" ||
          this.messages.get(messageId) !== null
        )
          invalidRecord();
        if (this.inFlight && this.inFlight !== messageId) invalidRecord();
        this.inFlight = undefined;
        this.messages.set(messageId, entry.number);
      }
      this.messageKey = undefined;
      this.indices.clear();
      this.continuingText = false;
      this.lastTurn = {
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
      return true;
    }
    if (!entry || typeof entry.type !== "string") invalidRecord();
    if (
      !["text", "tool", "permission", "selection", "omitted", "end"].includes(
        entry.type,
      )
    )
      return false;
    const run = entry.number === 0 && !last && entry.type !== "end";
    if (!run && (last?.status !== "running" || entry.number !== last.number))
      invalidRecord();
    const events = () => {
      if (!last) return this.runEvents;
      last.events ??= [];
      return last.events;
    };
    const output = (at: string) => {
      if (last && (!last.firstOutputAt || at < last.firstOutputAt))
        last.firstOutputAt = at;
    };
    if (entry.type === "omitted") {
      this.continuingText = false;
      if (last) last.omittedEvents++;
      return true;
    }
    if (
      entry.type === "tool" ||
      entry.type === "permission" ||
      entry.type === "selection"
    ) {
      if (this.view !== "history") return false;
      const { number, at, ...rest } = entry;
      if (typeof at !== "string") invalidRecord();
      const event = (
        entry.type === "tool" ? rest : { ...rest, at }
      ) as TurnEvent;
      this.continuingText = false;
      let key: string | undefined;
      if (event.type === "tool") {
        output(event.startedAt);
        key = `tool:${event.toolCallId}`;
      }
      if (event.type === "permission") key = `permission:${event.requestId}`;
      const list = events();
      const index = key === undefined ? undefined : this.indices.get(key);
      if (index !== undefined) list[index] = event;
      else {
        if (key !== undefined) this.indices.set(key, list.length);
        list.push(event);
      }
      return true;
    }
    if (entry.type === "text" && typeof entry.text === "string") {
      const { messageKey } = entry;
      if (messageKey !== undefined && typeof messageKey !== "string")
        invalidRecord();
      const boundary =
        messageKey !== undefined &&
        this.messageKey !== undefined &&
        this.messageKey !== messageKey;
      if (messageKey !== undefined) this.messageKey = messageKey;
      if (entry.at !== undefined && typeof entry.at !== "string")
        invalidRecord();
      if (this.view === "history" && typeof entry.at === "string") {
        output(entry.at);
        const list = events();
        const previous = list.at(-1);
        if (this.continuingText && !boundary && previous?.type === "text")
          list[list.length - 1] = {
            ...previous,
            text: previous.text + entry.text,
          };
        else list.push({ type: "text", at: entry.at, text: entry.text });
        this.continuingText = true;
      }
      if (last && this.view !== "finalResponse") {
        if (boundary) last.response += "\n\n";
        last.response += entry.text;
      }
      return entry.at !== undefined || boundary || entry.text.length > 0;
    }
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
    return true;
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
      return { source: "final", text: turn.finalResponse };
    return turn.response ? { source: "transcript", text: turn.response } : null;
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

  snapshot(session: SessionRecord) {
    const turns = this.turns.map((turn) => ({ ...turn }));
    const last = turns.at(-1);
    if (last?.status === "running" && session.status !== "running") {
      last.status = session.status;
      last.finishedAt = session.finishedAt;
    }
    const project = (events: TurnEvent[], finishedAt: string | null) =>
      events.map((event) =>
        event.type === "permission" && event.outcome === "pending"
          ? {
              ...event,
              outcome: "cancelled" as const,
              decidedBy: "runner" as const,
              decidedAt: finishedAt,
            }
          : event,
      );
    for (const turn of turns)
      if (turn.events)
        turn.events =
          turn.status === "running"
            ? [...turn.events]
            : project(turn.events, turn.finishedAt);
    const pendingStatus = session.status === "running" ? "queued" : "discarded";
    const messages = Array.from(this.messages, ([messageId, turnNumber]) => {
      if (turnNumber === "discarded")
        return {
          ...this.messageInfo.get(messageId),
          messageId,
          status: "discarded" as const,
          turnNumber: null,
        };
      let status: "queued" | "discarded" | "unknown" | "delivered" =
        pendingStatus;
      if (turnNumber !== null) status = "delivered";
      // An abrupt owner exit can split the ACP write and its journal acknowledgement.
      else if (
        messageId === this.inFlight &&
        session.status === "interrupted" &&
        session.finishedAt === null
      )
        status = "unknown";
      return {
        ...this.messageInfo.get(messageId),
        messageId,
        status,
        turnNumber,
      };
    });
    return {
      sessionId: session.id,
      ...(session.permissionPending ? { permissionPending: true } : {}),
      available: this.available,
      turns,
      ...(this.runEvents.length
        ? {
            runEvents:
              session.status === "running"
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
    ...(full ? { response: journal.latestResponse() } : {}),
    ...(final ? { finalResponse: journal.latestFinalResponse() } : {}),
    ...(result ? { result: journal.latestResult() } : {}),
  };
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

export async function* turnHistory(
  selected: SessionRecord,
  options: {
    watch: boolean;
    signal: AbortSignal;
    matchesCaller?: (session: SessionRecord) => boolean;
  },
) {
  const path = journalPath(selected.id);
  const journal = new TurnJournal();
  const { signal } = options;
  if (signal.aborted) return;
  if (!options.watch || selected.status !== "running") {
    await journal.drain(path);
    yield journal.snapshot(selected);
    return;
  }

  let pending = true;
  const metadata = sessionRecordPath(selected);
  let checkSession = true;
  let resume: (() => void) | undefined;
  function wake() {
    pending = true;
    resume?.();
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
    let printed: string | undefined;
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
      if (checkSession) {
        checkSession = false;
        session = await readCurrentSession(metadata);
        if (
          session.id !== selected.id ||
          session.dispatcher !== selected.dispatcher ||
          options.matchesCaller?.(session) === false
        )
          throw new Error("The selected session record changed identity.");
      }
      // The writer flushes the journal before publishing terminal metadata.
      const changed = await journal.drain(path);
      if (signal.aborted) return;
      const terminal = session.status !== "running";
      if (
        first ||
        changed ||
        terminal ||
        permissionPending !== session.permissionPending
      ) {
        const snapshot = journal.snapshot(session);
        // The terminal poll often sees the state the last journal record gave.
        const serialized = JSON.stringify(snapshot);
        if (serialized !== printed) yield snapshot;
        printed = serialized;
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
