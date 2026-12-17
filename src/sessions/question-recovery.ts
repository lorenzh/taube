// Reconciles an open question against a confirmed terminal record under its session lock.
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "../home.ts";
import { uuidPattern } from "../session-channel.ts";
import type { SessionWithQuestions } from "../sessions.ts";
import { isRecord } from "../shared/record.ts";
import { attachmentMime, readStoredAttachment } from "./attachments.ts";
import {
  type CallerQuestion,
  type CallerQuestionAnswer,
  checkQuestionEnvelope,
  readQuestion,
  validateAnswer,
} from "./question.ts";

const maxRecoveryBytes = 64 * 1024 * 1024;

function committedPrefix(text: string) {
  if (!text.endsWith("\n")) return;
  const records = text
    .trimEnd()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  if (!records.every(isRecord)) return;
  const events = records.flatMap((entry) => {
    if (entry.type === "queued" && isRecord(entry.answerEvent))
      return [entry.answerEvent];
    return "seq" in entry ? [entry] : [];
  });
  if (!events.every((entry, index) => entry.seq === index + 1)) return;
  return { records, events };
}

function recoverQueuedAnswer(
  queued: Record<string, unknown>[],
  event: Record<string, unknown>,
  question: CallerQuestion,
): CallerQuestionAnswer | undefined {
  if (queued.length !== 1) return;
  const [entry] = queued;
  const answer = entry.answer;
  if (
    entry.answerEvent !== event ||
    !isRecord(answer) ||
    event.questionId !== question.id ||
    event.type !== "question_answered" ||
    answer.questionId !== question.id ||
    answer.delivery !== "follow_up" ||
    typeof answer.at !== "string" ||
    answer.at !== event.at ||
    typeof answer.answerer !== "string" ||
    typeof answer.autoApplied !== "boolean" ||
    answer.autoApplied !== event.autoApplied ||
    typeof answer.messageId !== "string" ||
    entry.messageId !== answer.messageId ||
    !uuidPattern.test(answer.messageId) ||
    !Array.isArray(answer.attachments)
  )
    return;
  validateAnswer(question, answer);
  return answer as CallerQuestionAnswer;
}

function recoverToolAnswer(
  event: Record<string, unknown>,
  question: CallerQuestion,
) {
  const answer = event.answer;
  if (
    event.type !== "question_answered" ||
    event.questionId !== question.id ||
    event.delivery !== "tool_result" ||
    !isRecord(answer) ||
    answer.questionId !== question.id ||
    answer.delivery !== "tool_result" ||
    answer.at !== event.at ||
    typeof answer.at !== "string" ||
    typeof answer.answerer !== "string" ||
    typeof answer.autoApplied !== "boolean" ||
    answer.autoApplied !== event.autoApplied ||
    typeof answer.receiptId !== "string" ||
    !uuidPattern.test(answer.receiptId) ||
    !Array.isArray(answer.attachments)
  )
    return;
  validateAnswer(question, answer);
  return answer as CallerQuestionAnswer;
}

async function verifyAnswerAttachments(
  id: string,
  answer: Pick<CallerQuestionAnswer, "attachments">,
) {
  if (answer.attachments.length > 4) return false;
  for (const attachment of answer.attachments) {
    if (
      !isRecord(attachment) ||
      typeof attachment.id !== "string" ||
      typeof attachment.name !== "string"
    )
      return false;
    const bytes = await readStoredAttachment(id, attachment.id);
    if (
      bytes.length !== attachment.size ||
      attachmentMime(bytes) !== attachment.mimeType
    )
      return false;
  }
  return true;
}

type RecoveryContext = {
  sessionId: string;
  question: CallerQuestion;
  finishedAt: string;
  watermark: number;
};
type Prefix = NonNullable<ReturnType<typeof committedPrefix>>;

async function recoverUnpublished(
  file: FileHandle,
  prefix: Prefix,
  context: RecoveryContext,
) {
  const { question, watermark, sessionId } = context;
  const last = prefix.events.at(-1);
  if (!last || prefix.events.length !== watermark + 1) return;
  const queued = relatedQueue(prefix, question.id);
  const answer = queued.length
    ? recoverQueuedAnswer(queued, last, question)
    : recoverToolAnswer(last, question);
  if (answer && !(await verifyAnswerAttachments(sessionId, answer))) return;
  if (
    !answer &&
    (queued.length ||
      last.type !== "question_closed" ||
      last.questionId !== question.id)
  )
    return;
  await file.sync();
  return { eventWatermark: watermark + 1, answer };
}

function relatedQueue(prefix: Prefix, id: string) {
  return prefix.records.filter(
    (entry) => entry.type === "queued" && entry.answersQuestionId === id,
  );
}

async function reconcilePrefix(
  file: FileHandle,
  prefix: Prefix,
  context: RecoveryContext,
) {
  const { question, watermark } = context;
  const { events } = prefix;
  const id = question.id;
  if (events.length !== watermark)
    return recoverUnpublished(file, prefix, context);
  if (relatedQueue(prefix, id).length) return;
  const asked = events.find(
    (event) => event.type === "question_asked" && event.questionId === id,
  );
  if (
    !asked ||
    events.some(
      (event) => event.questionId === id && event.type !== "question_asked",
    )
  )
    return;
  return appendClosure(file, context, asked.originatingTurn);
}

async function appendClosure(
  file: FileHandle,
  { question, watermark, finishedAt }: RecoveryContext,
  originatingTurn: unknown,
) {
  const reason =
    question.deadline && Date.parse(question.deadline) <= Date.parse(finishedAt)
      ? "expired"
      : "cancelled";
  const seq = watermark + 1;
  await file.appendFile(
    `${JSON.stringify({
      type: "question_closed",
      seq,
      at: finishedAt,
      questionId: question.id,
      originatingTurn,
      reason,
      number: 0,
    })}\n`,
  );
  await file.sync();
  return { eventWatermark: seq };
}

type Recovered = {
  eventWatermark: number;
  answer?: CallerQuestionAnswer;
  admitted?: CallerQuestion;
};

function admittedQuestion(asked: Record<string, unknown> | undefined) {
  const question = asked?.question;
  if (
    asked?.type !== "question_asked" ||
    !isRecord(question) ||
    typeof question.id !== "string" ||
    !uuidPattern.test(question.id) ||
    question.id !== asked.questionId ||
    question.at !== asked.at ||
    !Array.isArray(question.attachments) ||
    !isRecord(question.sessionContext) ||
    (question.sessionContext.brief !== null &&
      typeof question.sessionContext.brief !== "string") ||
    typeof question.deadline !== "string" ||
    !Number.isFinite(Date.parse(question.deadline))
  )
    return;
  checkQuestionEnvelope(question);
  readQuestion({ ...question, attachments: [] });
  return question as CallerQuestion;
}

async function recoverAdmission(
  file: FileHandle,
  prefix: Prefix,
  { sessionId, watermark, finishedAt }: Omit<RecoveryContext, "question">,
): Promise<Recovered | undefined> {
  const asked = prefix.events[watermark];
  const admitted = admittedQuestion(asked);
  if (!admitted || !(await verifyAnswerAttachments(sessionId, admitted)))
    return;
  const close = prefix.events[watermark + 1];
  if (!close && prefix.events.length === watermark + 1) {
    const committed = await appendClosure(
      file,
      {
        sessionId,
        question: admitted,
        watermark: watermark + 1,
        finishedAt,
      },
      asked?.originatingTurn,
    );
    return { ...committed, admitted };
  }
  if (
    prefix.events.length === watermark + 2 &&
    close?.type === "question_closed" &&
    close.questionId === admitted.id &&
    close.at === finishedAt &&
    close.originatingTurn === asked?.originatingTurn
  ) {
    await file.sync();
    return { eventWatermark: watermark + 2, admitted };
  }
}

export async function recoverQuestion(
  session: SessionWithQuestions,
): Promise<Recovered | undefined> {
  const id = session.questionId;
  const finishedAt = session.finishedAt;
  const watermark = session.eventWatermark;
  if (
    !finishedAt ||
    watermark === undefined ||
    session.status === "running" ||
    session.status === "queued" ||
    !uuidPattern.test(session.id)
  )
    return;
  const question = session.questions?.find(
    ({ question }) => question.id === id,
  )?.question;
  if (session.questionPending && !question) return;
  const path = join(taubeHome(), "turns", `${session.id}.ndjson`);
  const file = await open(
    path,
    constants.O_RDWR |
      constants.O_APPEND |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxRecoveryBytes) return;
    const prefix = committedPrefix(await file.readFile("utf8"));
    if (!prefix) return;
    if (!question)
      return await recoverAdmission(file, prefix, {
        sessionId: session.id,
        watermark,
        finishedAt,
      });
    return await reconcilePrefix(file, prefix, {
      sessionId: session.id,
      question,
      finishedAt,
      watermark,
    });
  } finally {
    await file.close();
  }
}
