import { createHash, randomUUID } from "node:crypto";
// Lists questions and relays validated answers and attachments for a session.
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { callerOptions } from "../caller.ts";
import {
  FollowUpNotAccepted,
  FollowUpReceiptUnknown,
  sendQuestionAnswer,
} from "../session-channel.ts";
import {
  type AnswerActor,
  matchingReceipt,
  removeSubmission,
  stageSubmission,
} from "../sessions/answer-submission.ts";
import {
  decodeAttachments,
  uploadLimit,
} from "../sessions/attachment-frames.ts";
import {
  attachmentLimit,
  checkAttachmentTotal,
  readAttachmentSource,
  readStoredAttachment,
} from "../sessions/attachments.ts";
import { validateAnswer } from "../sessions/question.ts";
import type { SessionWithQuestions as SessionRecord } from "../sessions.ts";
import { isRecord } from "../shared/record.ts";

type Command = "questions" | "answer" | "attachment";
function parse(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      choose: { type: "string" },
      "question-id": { type: "string" },
      text: { type: "string" },
      other: { type: "string" },
      comment: { type: "string" },
      attach: { type: "string", multiple: true },
      out: { type: "string", short: "o" },
      output: { type: "string" },
      "relay-attachments": { type: "boolean" },
      "relay-attachment-info": { type: "boolean" },
      "relay-attachment-bytes": { type: "boolean" },
      "relay-binary-attachments": { type: "boolean" },
      ...callerOptions,
      dispatcher: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

export async function attachmentFiles(paths: string[]) {
  if (paths.length > 4)
    throw new Error("At most four attachments are allowed.");
  let total = 0;
  const files = [];
  for (const path of paths) {
    const bytes = await readAttachmentSource(path);
    total += bytes.length;
    checkAttachmentTotal(total);
    files.push({ name: basename(path), data: bytes.toString("base64") });
  }
  return files;
}

async function fromStdin(binary: boolean) {
  const maxBytes = binary ? uploadLimit : 768 * 1024;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) throw new Error("Attachment payload is too large.");
    chunks.push(buffer);
  }
  const buffer = Buffer.concat(chunks);
  if (binary) return decodeAttachments(buffer);
  const parsed: unknown = JSON.parse(buffer.toString("utf8"));
  if (
    !Array.isArray(parsed) ||
    parsed.length > 4 ||
    !parsed.every(
      (file: unknown) =>
        isRecord(file) &&
        typeof file.name === "string" &&
        typeof file.data === "string",
    )
  )
    throw new Error("Invalid attachment payload.");
  return parsed as Awaited<ReturnType<typeof attachmentFiles>>;
}

export async function saveAttachment(
  directory: string,
  value: unknown,
  digest?: string,
) {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.data !== "string"
  )
    throw new Error("Invalid attachment from session host.");
  const name = basename(value.name);
  if (!name || name === "." || name === "..")
    throw new Error("Invalid attachment name.");
  const bytes = Buffer.from(value.data, "base64");
  if (bytes.length > attachmentLimit)
    throw new Error("Attachment is larger than 10 MiB.");
  if (digest && createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Attachment digest does not match the requested ID.");
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  const temporary = join(directory, `.taube-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    await link(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return { path };
}

function attachments(session: SessionRecord) {
  return (session.questions ?? []).flatMap(({ question, answer }) => [
    ...question.attachments,
    ...(answer?.attachments ?? []),
  ]);
}

async function fetch(
  session: SessionRecord,
  id: string,
  values: ReturnType<typeof parse>["values"],
) {
  const file = attachments(session).find((file) => file.id === id);
  if (!file) throw new Error("Attachment was not found in this session.");
  if (values["relay-attachment-info"]) return file;
  const bytes = await readStoredAttachment(session.id, file.id);
  if (values["relay-attachment-bytes"]) {
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(bytes, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    return;
  }
  if (values["relay-attachments"])
    return { name: file.name, data: bytes.toString("base64") };
  const directory = values.out ?? values.output;
  if (!directory) throw new Error("Supply -o DIR.");
  return saveAttachment(directory, {
    name: file.name,
    data: bytes.toString("base64"),
  });
}

type Resolve = (
  id: string,
  values: ReturnType<typeof parse>["values"],
) => Promise<{ session: SessionRecord; actor: AnswerActor }>;

function printQuestions(session: SessionRecord) {
  console.log(
    JSON.stringify({
      sessionId: session.id,
      questionPending: session.questionPending,
      recoveryPending:
        (session.questionPending && session.status !== "running") || undefined,
      questions: session.questions ?? [],
    }),
  );
}

export async function sessionQuestions(
  command: Command,
  args: string[],
  help: string,
  resolve: Resolve,
) {
  const { values, positionals } = parse(args);
  if (values.help) {
    console.log(help);
    return 0;
  }
  const [id, attachment] = positionals;
  if (!id || positionals.length !== (command === "attachment" ? 2 : 1))
    throw new Error(
      "Supply a session ID and, for attachment, an attachment ID.",
    );
  const { session, actor } = await resolve(id, values);
  if (command === "questions") {
    printQuestions(session);
    return 0;
  }
  if (command === "attachment") {
    const result = await fetch(session, attachment, values);
    if (result !== undefined) console.log(JSON.stringify(result));
    return 0;
  }
  return submitAnswer(session, actor, values, () => resolve(id, values));
}

function existingReceipt(
  answer: NonNullable<
    NonNullable<SessionRecord["questions"]>[number]["answer"]
  >,
  input: ReturnType<typeof validateAnswer>,
  files: Awaited<ReturnType<typeof attachmentFiles>>,
  actor: AnswerActor,
) {
  const receipt = matchingReceipt(answer, input, files, actor);
  if (!receipt)
    throw new Error(
      "The question already has a different or non-retryable answer.",
    );
  return receipt;
}

async function answerAttachments(values: ReturnType<typeof parse>["values"]) {
  const binary = values["relay-binary-attachments"];
  const legacy = values["relay-attachments"];
  const paths = values.attach ?? [];
  if ((binary || legacy) && (paths.length || (binary && legacy)))
    throw new Error("Choose one attachment source for the answer.");
  return binary || legacy ? fromStdin(!!binary) : attachmentFiles(paths);
}

async function submitAnswer(
  session: SessionRecord,
  actor: AnswerActor,
  values: ReturnType<typeof parse>["values"],
  refresh: () => ReturnType<Resolve>,
) {
  const entry = session.questions?.find(
    ({ question }) => question.id === values["question-id"],
  );
  if (
    !entry ||
    (!entry.answer &&
      (session.status !== "running" ||
        !session.questionPending ||
        entry !== session.questions?.at(-1)))
  )
    throw new Error(
      "Supply the current open --question-id from sessions questions.",
    );
  const { question, answer } = entry;
  const input = validateAnswer(question, {
    choices: values.choose?.split(","),
    text: values.text,
    other: values.other,
    comment: values.comment,
  });
  const files = await answerAttachments(values);
  const messageId = await settleSubmission(
    { sessionId: session.id, questionId: question.id, actor },
    input,
    files,
    { answer, refresh },
  );
  console.log(
    JSON.stringify({
      sessionId: session.id,
      questionId: question.id,
      receiptId: messageId,
    }),
  );
  return 0;
}

async function settleSubmission(
  { sessionId, questionId, actor }: Parameters<typeof stageSubmission>[0],
  input: ReturnType<typeof validateAnswer>,
  files: Awaited<ReturnType<typeof attachmentFiles>>,
  {
    answer,
    refresh,
  }: {
    answer?: import("../sessions/question.ts").CallerQuestionAnswer;
    refresh: () => ReturnType<Resolve>;
  },
) {
  if (answer) return existingReceipt(answer, input, files, actor);
  const submissionId = await stageSubmission(
    { sessionId, questionId, actor },
    files,
  );
  let uncertain = false;
  try {
    return await sendQuestionAnswer(sessionId, {
      type: "answer",
      questionId,
      actor,
      answerer: `${actor.host}:${actor.conversationId}`,
      input,
      submissionId,
    });
  } catch (error) {
    uncertain = error instanceof FollowUpReceiptUnknown;
    if (!uncertain && !(error instanceof FollowUpNotAccepted)) throw error;
    const { session } = await refresh();
    const committed = session.questions?.find(
      ({ question }) => question.id === questionId,
    )?.answer;
    if (!committed) throw error;
    uncertain = false;
    return existingReceipt(committed, input, files, actor);
  } finally {
    if (submissionId && !uncertain)
      await removeSubmission(sessionId, submissionId);
  }
}
