// Owns question lifetime, answer delivery, and coalesced progress for a dispatch.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PromptCapabilities } from "@agentclientprotocol/sdk";
import type { CallerTool } from "../contract.ts";
import type { AnswerRequest, FollowUp } from "../session-channel.ts";
import { matchingReceipt } from "../sessions/answer-submission.ts";
import {
  attachmentContent,
  storeAttachment,
  storeCalleeAttachments,
} from "../sessions/attachments.ts";
import { readBrief } from "../sessions/brief-store.ts";
import type {
  CallerQuestion,
  CallerQuestionAnswer,
} from "../sessions/question.ts";
import {
  checkQuestionEnvelope,
  QuestionEnvelopeTooLarge,
  questionLimit,
  readProgress,
  validateAnswer,
} from "../sessions/question.ts";
import {
  QuestionCapacityBusy,
  reserveQuestionSlot,
} from "../sessions/question-pool.ts";
import type { startSession } from "../sessions.ts";
import type { openTurnJournal } from "../turn-journal.ts";
import { toolResult } from "./caller-mcp.ts";
import { CallerProgress } from "./caller-progress.ts";
import {
  answerPrompt,
  autoRequest,
  blockingWindowMs,
  diffStat,
  profileQuestion,
  questionContext,
  readAnswerSubmission,
} from "./question-context.ts";

type Pending = {
  question: CallerQuestion;
  originatingTurn: number;
  done: PromiseWithResolvers<CallerQuestionAnswer | undefined>;
  blockingUntil: number;
  timer?: ReturnType<typeof setTimeout>;
  busy: boolean;
  returningToolResult?: boolean;
  interrupted?: boolean;
};

type Options = {
  record: Awaited<ReturnType<typeof startSession>>;
  journal: Awaited<ReturnType<typeof openTurnJournal>>;
  instruction: string;
  cwd: string;
  signal: AbortSignal;
  deadlineMs?: number;
  questionCapacity: number;
  reserve: (id: string) => boolean;
  release: (id: string) => void;
  enqueue: (
    request: FollowUp,
    messageId: string,
    commit: (queuedAt: string) => Promise<void>,
  ) => Promise<boolean | "unsupported">;
  fail: (error: unknown) => void;
  onQuestion: (question: CallerQuestion) => void;
};

export class CallerTools {
  private pending?: Pending;
  private releaseSlot?: () => Promise<void>;
  private answers = Promise.resolve();
  private commit?: Promise<boolean>;
  private opening = false;
  private promptRevision = 0;
  private closed = false;
  private promptCapabilities?: PromptCapabilities;
  private blockingMs = 0;
  private attachmentEnabled = true;
  private readonly progress: CallerProgress;
  private projection: Promise<unknown> = Promise.resolve();
  private readonly questions: {
    question: CallerQuestion;
    answer?: CallerQuestionAnswer;
  }[] = [];

  private readonly options: Options;

  constructor(options: Options) {
    this.options = options;
    this.progress = new CallerProgress(
      (current) =>
        this.project(async () => {
          const seq = await options.journal.callerEvent({
            ...current,
            type: "progress",
          });
          await options.record.setProgress(current, seq);
        }),
      options.fail,
    );
  }

  private project<T>(commit: () => Promise<T>) {
    const next = this.projection.then(commit);
    this.projection = next;
    return next;
  }

  acceptManual(request: AnswerRequest, messageId: string) {
    const next = this.answers.then(async () => {
      const entry = this.questions.find(
        ({ question }) => question.id === request.questionId,
      );
      if (!entry || !request.actor)
        return { answerRejection: "not_pending" as const };
      let input: ReturnType<typeof validateAnswer>;
      let files: Awaited<ReturnType<typeof readAnswerSubmission>>;
      try {
        input = validateAnswer(entry.question, request.input);
        files = await readAnswerSubmission(
          request,
          this.options.record.id,
          this.attachmentEnabled,
        );
      } catch {
        return { answerRejection: "invalid_answer" as const };
      }
      if (entry.answer) {
        const receipt = matchingReceipt(
          entry.answer,
          input,
          files,
          request.actor,
        );
        return receipt
          ? { answerReceiptId: receipt }
          : { answerRejection: "conflict" as const };
      }
      return (
        (await this.accept(request, false, messageId, files)) || {
          answerRejection: "not_pending" as const,
        }
      );
    });
    this.answers = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async accept(
    request: AnswerRequest,
    autoApplied = false,
    messageId: string = randomUUID(),
    verifiedFiles?: Awaited<ReturnType<typeof readAnswerSubmission>>,
  ) {
    const { record, signal } = this.options;
    const current = this.pending;
    if (
      !current ||
      this.closed ||
      signal.aborted ||
      current.busy ||
      current.interrupted ||
      current.question.id !== request.questionId
    )
      return false;
    if (this.deadlineWon(current, autoApplied)) return false;
    const answerInput = validateAnswer(current.question, request.input);
    current.busy = true;
    try {
      const files =
        verifiedFiles ??
        (await readAnswerSubmission(
          request,
          this.options.record.id,
          this.attachmentEnabled,
        ));
      const attachments = await Promise.all(
        files.map(({ name, data }) =>
          storeAttachment(record.id, name, Buffer.from(data, "base64")),
        ),
      );
      if (
        this.closed ||
        signal.aborted ||
        this.deadlineWon(current, autoApplied)
      )
        return false;
      const blocking = performance.now() < current.blockingUntil;
      const answer: CallerQuestionAnswer = {
        ...answerInput,
        questionId: current.question.id,
        at: new Date().toISOString(),
        answerer: request.actor
          ? `${request.actor.host}:${request.actor.conversationId}`
          : request.answerer,
        autoApplied,
        attachments,
        delivery: blocking ? "tool_result" : "follow_up",
        messageId: blocking ? undefined : messageId,
        receiptId: blocking ? messageId : undefined,
      };
      try {
        checkQuestionEnvelope(answer);
      } catch (error) {
        if (error instanceof QuestionEnvelopeTooLarge && !autoApplied)
          return false;
        throw error;
      }
      current.returningToolResult = blocking;
      this.commit = this.project(async () => {
        if (
          this.closed ||
          signal.aborted ||
          current.interrupted ||
          this.deadlineWon(current, autoApplied)
        )
          return false;
        return this.publishAnswer(current, answer);
      });
      return await this.commit.catch((error) => {
        this.options.fail(error);
        throw error;
      });
    } finally {
      this.commit = undefined;
      current.busy = false;
    }
  }

  private deadlineWon(current: Pending, autoApplied: boolean) {
    const deadline = current.question.deadline;
    if (autoApplied || !deadline || Date.parse(deadline) > Date.now())
      return false;
    this.expire(current);
    return true;
  }

  private async publishAnswer(current: Pending, answer: CallerQuestionAnswer) {
    const seq = await this.commitDelivery(current, answer);
    if (seq === undefined) return false;
    const { record } = this.options;
    const entry = this.questions.at(-1);
    if (entry?.question.id === current.question.id) entry.answer = answer;
    await record.setQuestions(this.questions, false, seq);
    clearTimeout(current.timer);
    this.pending = undefined;
    await this.releaseAdmission(current.question.id);
    current.done.resolve(answer);
    return true;
  }

  private async commitDelivery(current: Pending, answer: CallerQuestionAnswer) {
    const { journal, enqueue } = this.options;
    if (!answer.messageId)
      return journal.answerToolResult(answer, current.originatingTurn);
    let seq: number | undefined;
    const queued = await enqueue(
      {
        type: "message",
        text: answerPrompt(current.question, answer),
        answersQuestionId: current.question.id,
      },
      answer.messageId,
      async (queuedAt) => {
        seq = await journal.queueAnswer(
          answer,
          current.originatingTurn,
          queuedAt,
        );
      },
    );
    return queued === true ? seq : undefined;
  }

  private armDeadline(current: Pending) {
    const deadline = Date.parse(
      current.question.deadline ?? current.question.at,
    );
    current.timer = setTimeout(
      () => this.expire(current),
      Math.max(0, deadline - Date.now()),
    );
  }

  private expire(current: Pending) {
    const { signal, fail } = this.options;
    if (
      this.pending !== current ||
      this.closed ||
      signal.aborted ||
      current.interrupted
    )
      return;
    if (current.busy) {
      current.timer = setTimeout(() => this.expire(current), 50);
      return;
    }
    if (this.options.deadlineMs === undefined) {
      current.busy = true;
      void this.closeQuestion(current, "expired").catch(fail);
      return;
    }
    void this.accept(autoRequest(current.question), true)
      .then((accepted) => {
        if (!accepted && !this.closed && !signal.aborted)
          current.timer = setTimeout(() => this.expire(current), 100);
      })
      .catch(fail);
  }

  private async releaseAdmission(id: string) {
    this.options.release(id);
    const release = this.releaseSlot;
    this.releaseSlot = undefined;
    await release?.();
  }

  private async open(input: unknown) {
    const {
      record,
      journal,
      cwd,
      signal,
      deadlineMs,
      instruction,
      onQuestion,
    } = this.options;
    if (this.opening || this.pending)
      throw new Error("A question is already open for this session.");
    if (this.questions.length >= questionLimit)
      throw new Error("The session question limit is three.");
    const { question, paths } = profileQuestion(input, this.attachmentEnabled);
    this.opening = true;
    const id = randomUUID();
    const revision = this.promptRevision;
    try {
      this.releaseSlot = await reserveQuestionSlot(
        this.options.questionCapacity,
        signal,
      );
      if (!this.releaseSlot) throw new QuestionCapacityBusy();
      if (!this.options.reserve(id))
        throw new Error("The session cannot reserve answer delivery.");
      const [attachments, stat] = await Promise.all([
        storeCalleeAttachments(record.id, cwd, paths),
        diffStat(cwd),
      ]);
      if (signal.aborted || this.closed || revision !== this.promptRevision)
        throw new Error("Question prompt scope ended before admission.");
      const at = new Date();
      const enriched: CallerQuestion = {
        ...question,
        id,
        at: at.toISOString(),
        attachments,
        deadline: new Date(
          at.getTime() + (deadlineMs ?? 300_000),
        ).toISOString(),
        sessionContext: questionContext(
          instruction,
          record,
          this.progress.latest?.phase,
          stat,
        ),
      };
      checkQuestionEnvelope(enriched);
      const current: Pending = {
        question: enriched,
        originatingTurn: journal.activeTurn ?? journal.lastTurn,
        done: Promise.withResolvers(),
        blockingUntil:
          performance.now() + blockingWindowMs(this.blockingMs, deadlineMs),
        busy: false,
      };
      this.pending = current;
      this.questions.push({ question: enriched });
      await this.project(async () => {
        const seq = await journal.admitQuestion(
          enriched,
          current.originatingTurn,
        );
        await record.setQuestions(this.questions, true, seq);
      });
      onQuestion(enriched);
      if (this.pending === current && !current.interrupted)
        this.armDeadline(current);
      return current;
    } finally {
      this.opening = false;
      if (this.pending?.question.id !== id) await this.releaseAdmission(id);
    }
  }

  private async ask(input: unknown) {
    const { signal } = this.options;
    const current = await this.open(input);
    const remaining = current.blockingUntil - performance.now();
    const result =
      remaining > 0
        ? await Promise.race([
            current.done.promise,
            delay(remaining, undefined, { signal, ref: false }),
          ])
        : undefined;
    const answer =
      result ??
      (current.returningToolResult ? await current.done.promise : undefined);
    if (answer?.delivery === "tool_result")
      return toolResult(
        { status: "answered", questionId: current.question.id, answer },
        await this.content(answer),
      );
    return toolResult({ status: "pending", questionId: current.question.id });
  }

  private content(answer: CallerQuestionAnswer) {
    return Promise.all(
      answer.attachments.map((file) =>
        attachmentContent(
          this.options.record.id,
          file,
          this.promptCapabilities,
        ),
      ),
    );
  }

  configure(
    capabilities: PromptCapabilities | undefined,
    measuredBlockingMs: number,
    attachmentEnabled = true,
  ) {
    this.promptCapabilities = capabilities;
    this.blockingMs = measuredBlockingMs;
    this.attachmentEnabled = attachmentEnabled;
  }

  call(name: CallerTool, args: unknown) {
    switch (name) {
      case "ask_caller":
        return this.ask(args);
      case "brief":
        return readBrief(this.options.record.id).then((brief) =>
          toolResult({ brief, questions: this.questions }),
        );
      case "progress":
        this.progress.update(readProgress(args));
        return toolResult({ status: "accepted" });
    }
  }

  endPrompt() {
    this.promptRevision++;
    if (this.pending) this.pending.blockingUntil = 0;
  }

  wait() {
    return this.pending?.done.promise;
  }

  async promptContent(questionId: string) {
    const answer = this.questions.find(
      ({ question }) => question.id === questionId,
    )?.answer;
    return answer ? this.content(answer) : [];
  }

  private closeQuestion(current: Pending, reason: "expired" | "cancelled") {
    return this.project(async () => {
      if (this.pending !== current) return;
      const { record, journal } = this.options;
      const seq = await journal.callerEvent({
        type: "question_closed",
        at: new Date().toISOString(),
        questionId: current.question.id,
        originatingTurn: current.originatingTurn,
        reason,
      });
      await record.setQuestions(this.questions, false, seq);
      this.pending = undefined;
      await this.releaseAdmission(current.question.id);
      current.done.resolve(undefined);
    });
  }

  reserveInterrupt(turn: number) {
    this.promptRevision++;
    const current = this.pending;
    if (current?.originatingTurn !== turn) return;
    current.interrupted = true;
    clearTimeout(current.timer);
  }

  async settleInterrupt(turn: number, cancelled: boolean) {
    const current = this.pending;
    if (current?.originatingTurn !== turn || !current.interrupted) return;
    if (cancelled) {
      await this.closeQuestion(current, "cancelled");
      return;
    }
    current.interrupted = false;
    this.armDeadline(current);
  }

  async close(ownsSession = true) {
    this.closed = true;
    await this.commit?.catch(this.options.fail);
    if (this.pending) {
      clearTimeout(this.pending.timer);
      const current = this.pending;
      if (ownsSession) await this.closeQuestion(current, "cancelled");
      await this.releaseAdmission(current.question.id);
      current.done.resolve(undefined);
    }
    await this.progress.close(ownsSession);
  }
}
