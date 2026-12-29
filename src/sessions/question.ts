// Validates the callee and caller sides of the question contract.
import type { SessionProgress } from "../contract.ts";
import { isRecord } from "../shared/record.ts";

export type QuestionAttachment = { size: number } & Record<
  "id" | "name" | "mimeType",
  string
>;

export type CallerQuestion = Record<
  "id" | "at" | "context" | "finding" | "question",
  string
> & {
  kind: "text" | "single" | "multi";
  options: { id: string; label: string; consequence: string }[];
  allowOther: boolean;
  canContinue: boolean;
  recommendation: ({ id: string } | { ids: string[] } | { text: string }) & {
    why: string;
  };
  attachments: QuestionAttachment[];
  deadline?: string;
  sessionContext: { brief: string | null } & Partial<
    Record<"alias" | "phase" | "diffStat", string | null>
  >;
};

export type QuestionAnswerInput = { choices?: string[] } & Partial<
  Record<"text" | "other" | "comment", string>
>;

export type CallerQuestionAnswer = QuestionAnswerInput &
  Record<"questionId" | "at" | "answerer", string> & {
    delivery: "tool_result" | "follow_up";
    autoApplied: boolean;
    attachments: QuestionAttachment[];
    messageId?: string;
    receiptId?: string;
  };

export const questionLimit = 3;
export const questionControlBytes = 65_536;

export class QuestionEnvelopeTooLarge extends Error {
  constructor() {
    super("Caller question or answer exceeds the serialized size limit.");
  }
}

export function checkQuestionEnvelope(value: unknown) {
  if (Buffer.byteLength(JSON.stringify(value)) > questionControlBytes)
    throw new QuestionEnvelopeTooLarge();
}

function string(value: unknown, name: string, limit = 4096): string {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    !value.trim() ||
    Buffer.byteLength(value) > limit
  )
    throw new Error(
      `${name} must be a non-empty string of at most ${limit} UTF-8 bytes.`,
    );
  return value;
}

function optionId(value: unknown) {
  const id = string(value, "option ID", 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id))
    throw new Error("Invalid option ID.");
  return id;
}

function readOptions(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12)
    throw new Error("Provide between one and twelve options.");
  const options = value.map((option: unknown) => {
    if (!isRecord(option)) throw new Error("Invalid option.");
    return {
      id: optionId(option.id),
      label: string(option.label, "label", 256),
      consequence: string(option.consequence, "consequence", 256),
    };
  });
  if (new Set(options.map(({ id }) => id)).size !== options.length)
    throw new Error("Option IDs must be unique.");
  return options;
}

function flag(value: unknown) {
  if (value !== undefined && typeof value !== "boolean")
    throw new Error("allowOther and canContinue must be booleans.");
  return value === true;
}

export function readQuestion(input: unknown) {
  if (!isRecord(input)) throw new Error("Expected question arguments.");
  checkQuestionEnvelope(input);
  const { kind, recommendation, attachments = [] } = input;
  if (kind !== "text" && kind !== "single" && kind !== "multi")
    throw new Error("kind must be text, single or multi.");
  if (!isRecord(recommendation)) throw new Error("Provide a recommendation.");
  const why = string(recommendation.why, "recommendation.why", 2048);
  if (
    kind === "text" &&
    input.options !== undefined &&
    (!Array.isArray(input.options) || input.options.length > 0)
  )
    throw new Error("Text questions cannot have choices.");
  const options = kind === "text" ? [] : readOptions(input.options);
  const preferred = readRecommendation(kind, options, recommendation, why);
  if (!Array.isArray(attachments) || attachments.length > 4)
    throw new Error("At most four attachments are allowed.");
  const question = {
    kind,
    context: string(input.context, "context", 2048),
    finding: string(input.finding, "finding", 2048),
    question: string(input.question, "question", 2048),
    recommendation: preferred,
    options,
    allowOther: flag(input.allowOther),
    canContinue: flag(input.canContinue),
  } satisfies Omit<
    CallerQuestion,
    "id" | "at" | "attachments" | "sessionContext" | "deadline"
  >;
  return {
    question,
    paths: attachments.map((path: unknown) => string(path, "attachment path")),
  };
}

export function validateAnswer(
  question: Pick<CallerQuestion, "kind" | "allowOther" | "options">,
  input: QuestionAnswerInput,
) {
  const { choices, text, other, comment } = input;
  if (
    [choices, text, other].filter((value) => value !== undefined).length !== 1
  )
    throw new Error("Choose exactly one of --choose, --text and --other.");
  if (comment !== undefined) string(comment, "comment");
  if (text !== undefined && question.kind === "text") string(text, "answer");
  else if (
    other !== undefined &&
    question.kind !== "text" &&
    question.allowOther
  )
    string(other, "other answer");
  else if (question.kind !== "text" && Array.isArray(choices)) {
    if (
      !choices.length ||
      new Set(choices).size !== choices.length ||
      (question.kind === "single" && choices.length !== 1) ||
      choices.some((id) => !question.options.some((option) => option.id === id))
    )
      throw new Error(
        "Choose the required number of distinct, known option IDs.",
      );
  } else throw new Error("Answer format is unavailable for this question.");
  return { choices, text, other, comment };
}

function readRecommendation(
  kind: CallerQuestion["kind"],
  options: CallerQuestion["options"],
  recommendation: Record<string, unknown>,
  why: string,
): CallerQuestion["recommendation"] {
  if (kind === "text")
    return { text: string(recommendation.text, "recommendation.text"), why };
  if (kind === "single") {
    const id = optionId(recommendation.id);
    validateAnswer({ kind, options, allowOther: false }, { choices: [id] });
    return { id, why };
  }
  if (!Array.isArray(recommendation.ids))
    throw new Error("Recommend one or more known options.");
  const ids = recommendation.ids.map(optionId);
  validateAnswer({ kind, options, allowOther: false }, { choices: ids });
  return { ids, why };
}

function progressCounter(
  value: unknown,
  min: number,
): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= min)
  );
}

export function readProgress(input: unknown): SessionProgress {
  if (!isRecord(input)) throw new Error("Expected progress arguments.");
  const { step, total, note } = input;
  if (
    !progressCounter(step, 0) ||
    !progressCounter(total, 1) ||
    (step !== undefined && total !== undefined && step > total)
  )
    throw new Error(
      "Expected optional integer progress counts with 0 <= step <= total and total >= 1.",
    );
  return {
    phase: string(input.phase, "phase", 100),
    step,
    total,
    note: note === undefined ? undefined : string(note, "note"),
    at: new Date().toISOString(),
  };
}

export function questionDeadline(value: string | undefined) {
  if (value === undefined) return;
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  const ms =
    match && Number(match[1]) * unit[(match[2] ?? "ms") as keyof typeof unit];
  if (!ms || ms < 1000 || ms > 900_000)
    throw new Error(
      "Invalid --question-deadline. Use a duration from 1s through 15m.",
    );
  return ms;
}
