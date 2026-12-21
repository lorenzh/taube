// Collects bounded, read-only worktree context for a caller question.
import { execFile } from "node:child_process";

import type { AnswerRequest } from "../session-channel.ts";
import { readSubmission } from "../sessions/answer-submission.ts";
import type {
  CallerQuestion,
  CallerQuestionAnswer,
} from "../sessions/question.ts";
import { readQuestion } from "../sessions/question.ts";
import { repositoryGit, repositoryRoot } from "../worktrees/repository-git.ts";

function requireAttachmentSupport(requested: unknown, enabled: boolean) {
  if (requested && !enabled)
    throw new Error("Attachments are unavailable on this caller-tool profile.");
}

export function profileQuestion(input: unknown, attachments: boolean) {
  const parsed = readQuestion(input);
  requireAttachmentSupport(parsed.paths.length, attachments);
  return parsed;
}

export async function readAnswerSubmission(
  request: AnswerRequest,
  sessionId: string,
  attachments: boolean,
) {
  requireAttachmentSupport(request.submissionId, attachments);
  if (!request.actor) return [];
  return readSubmission(
    { sessionId, questionId: request.questionId, actor: request.actor },
    request.submissionId,
  );
}

function shortContext(value?: string) {
  return value !== undefined && Buffer.byteLength(value) <= 256 ? value : null;
}

export function questionContext(
  instruction: string,
  record: {
    requestIdScope?: string;
    requestId?: string;
    progress?: { phase: string };
  },
  phase: string | undefined,
  stat?: string,
) {
  return {
    brief: shortContext(instruction.split("\n", 1)[0]),
    alias: shortContext(
      record.requestIdScope === "caller-project" ? record.requestId : undefined,
    ),
    phase: shortContext(phase ?? record.progress?.phase),
    diffStat: shortContext(stat),
  };
}

export function diffStat(cwd: string) {
  const args = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--stat",
    "HEAD",
    "--",
  ];
  if (repositoryRoot(cwd)) {
    return repositoryGit(cwd, args, { signal: AbortSignal.timeout(1000) }).then(
      (stdout) =>
        Buffer.byteLength(stdout) <= 256
          ? stdout.trim() || undefined
          : undefined,
      () => undefined,
    );
  }
  return new Promise<string | undefined>((done) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 1000, maxBuffer: 256 },
      (error, stdout) => done(error ? undefined : stdout.trim() || undefined),
    );
  });
}

export function answerPrompt(
  question: CallerQuestion,
  answer: CallerQuestionAnswer,
) {
  return [
    `Caller answer for question ${question.id}`,
    JSON.stringify({
      context: question.context,
      finding: question.finding,
      question: question.question,
      options: question.options,
    }),
    JSON.stringify(answer),
  ].join("\n");
}
// How long `ask_caller` may block. An explicit deadline applies the
// recommendation, so the call waits the full measured budget and returns that
// answer. The default expiry answers nothing, so the call never blocks past it.
export function blockingWindowMs(measuredMs: number, deadlineMs?: number) {
  return deadlineMs === undefined ? Math.min(measuredMs, 300_000) : measuredMs;
}

export function autoRequest(question: CallerQuestion): AnswerRequest {
  const preferred = question.recommendation;
  const choices = "id" in preferred ? [preferred.id] : undefined;
  const input =
    "text" in preferred
      ? { text: preferred.text }
      : { choices: "ids" in preferred ? preferred.ids : choices };
  return {
    type: "answer",
    questionId: question.id,
    answerer: "recommendation",
    input,
  };
}
