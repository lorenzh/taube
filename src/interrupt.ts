import type {
  DiscardReason,
  InterruptEntry,
  InterruptedBy,
  InterruptOutcome,
} from "./contract.ts";
import type { InterruptReply, InterruptRequest } from "./session-channel.ts";
import type { openTurnJournal } from "./turn-journal.ts";

type TurnJournal = Awaited<ReturnType<typeof openTurnJournal>>;

export const interruptNoteText =
  "The previous step was interrupted. Check the current state before continuing.";

// The turn ignored its cancel for the whole grace period.
export class InterruptTimeout extends Error {}

export type Reservation = {
  request: InterruptRequest;
  messageId: string;
  turn: number;
  at: string;
  // Messages queued at reservation; --discard-queued drops only these.
  backlog: string[];
  permissionIds: string[];
  timer?: NodeJS.Timeout;
  // Settles once the cancel was sent and reserved permissions were answered.
  cancelled?: Promise<void>;
  // Queued messages that a forced stop discarded.
  dropped: string[];
  journaled: "none" | "queued" | "sending" | "started" | "discarded";
  // The replacement prompt went to the adapter; its delivery can be unknown.
  transmitting?: true;
  // A reply that waits until the journal and the record are final.
  final?: InterruptReply;
  unknown?: true;
  settled?: true;
  reply: Promise<InterruptReply>;
  resolve(reply: InterruptReply): void;
};

export function notRunning(message?: string): InterruptReply {
  return { status: "error", code: "not_running", message };
}

export function interruptedBy(
  { messageId, request: { actor }, at }: Reservation,
  outcome: InterruptOutcome,
): InterruptedBy {
  return {
    messageId,
    dispatcher: actor.dispatcher,
    ...(actor.caller && { caller: actor.caller }),
    at,
    outcome,
  };
}

export function interruptEntry(
  { turn, messageId, request: { actor }, at }: Reservation,
  outcome: InterruptOutcome,
): InterruptEntry {
  return { turn, messageId, dispatcher: actor.dispatcher, at, outcome };
}

// The live runner's interrupt state. Only one interrupt is reserved at a time.
export class InterruptControl {
  private current?: Reservation;
  // A final journal or record write failed. A receipt would claim more.
  private unsaved = false;
  // Set while turns run. Returns undefined when no turn is active.
  handler?: (
    request: InterruptRequest,
    messageId: string,
  ) => Reservation | undefined;

  async accept(
    request: InterruptRequest,
    messageId: string,
    fallback: () => Promise<boolean | "unsupported">,
  ): Promise<InterruptReply> {
    if (this.current)
      return {
        status: "error",
        code: "interrupt_pending",
        message: "Another interrupt of this session is pending.",
      };
    const reservation = this.handler?.(request, messageId);
    if (reservation) return reservation.reply;
    // Without an active turn, the message is an ordinary follow-up.
    return (await fallback()) === true
      ? { status: "queued", interrupted: null }
      : notRunning();
  }

  reserve(
    request: InterruptRequest,
    messageId: string,
    turn: number,
    backlog: string[],
    permissionIds: string[],
  ) {
    const { promise, resolve } = Promise.withResolvers<InterruptReply>();
    const reservation: Reservation = {
      request,
      messageId,
      turn,
      at: new Date().toISOString(),
      backlog,
      permissionIds,
      dropped: [],
      journaled: "none",
      reply: promise,
      resolve,
    };
    this.current = reservation;
    return reservation;
  }

  settle(reservation: Reservation, reply: InterruptReply) {
    if (reservation.settled) return;
    reservation.settled = true;
    clearTimeout(reservation.timer);
    if (this.current === reservation) this.current = undefined;
    reservation.resolve(reply);
  }

  // Give the replacement its own delivery identity before transmission.
  queueReplacement(reservation: Reservation, journal: TurnJournal) {
    if (reservation.journaled !== "none") return;
    reservation.journaled = "queued";
    return journal.queue(
      reservation.messageId,
      reservation.request.text,
      reservation.at,
    );
  }

  handoff(reservation: Reservation, journal: TurnJournal) {
    void this.queueReplacement(reservation, journal);
    reservation.journaled = "sending";
    return journal.sending(reservation.messageId);
  }

  // Records a replacement that never started as discarded.
  async discard(
    reservation: Reservation,
    journal: TurnJournal,
    reason: DiscardReason,
  ) {
    if (reservation.journaled === "none")
      await journal.queue(
        reservation.messageId,
        reservation.request.text,
        reservation.at,
      );
    await journal.discard(reservation.messageId, reason);
    reservation.journaled = "discarded";
  }

  // Before the journal closes: an unsettled replacement did not run.
  async discardPending(journal: TurnJournal | undefined) {
    const reservation = this.current;
    if (
      !reservation ||
      reservation.settled ||
      reservation.journaled === "started" ||
      reservation.journaled === "discarded"
    )
      return;
    // A sent prompt may have reached the adapter before the run ended.
    if (reservation.journaled === "sending" || reservation.transmitting) {
      reservation.unknown = true;
      return;
    }
    try {
      if (!journal) throw new Error("No turn journal.");
      await this.discard(reservation, journal, "interrupt");
    } catch {
      reservation.unknown = true;
    }
  }

  // The receipt deadline does not decide the outcome of the handoff.
  lapse(reservation: Reservation) {
    this.settle(reservation, {
      status: "error",
      code: "outcome_unknown",
      message: `The interrupt could not be confirmed and saved within ${reservation.request.timeoutMs} ms.`,
    });
  }

  unpersisted() {
    this.unsaved = true;
  }

  // After the journal and the record are final.
  release() {
    const reservation = this.current;
    if (!reservation) return;
    this.settle(reservation, this.finalReply(reservation));
  }

  private finalReply(reservation: Reservation): InterruptReply {
    if (this.unsaved)
      return {
        status: "error",
        code: "outcome_unknown",
        message:
          "The runner ended the session but could not save its final journal or session record.",
      };
    if (reservation.final) return reservation.final;
    if (reservation.unknown)
      return {
        status: "error",
        code: "outcome_unknown",
        message: "The delivery of the interrupt message is unknown.",
      };
    return notRunning();
  }
}
