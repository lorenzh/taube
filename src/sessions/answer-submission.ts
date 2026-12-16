// Keeps attachment bytes out of the answer control frame and binds them to one caller and question.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CallerIdentity } from "../contract.ts";
import { taubeHome } from "../home.ts";
import { currentOwner } from "../sessions.ts";
import { isRecord } from "../shared/record.ts";
import {
  attachmentLimit,
  attachmentMime,
  checkAttachmentTotal,
  readBounded,
} from "./attachments.ts";

export type AnswerActor = CallerIdentity & { dispatcher: string | null };
type File = { name: string; data: string };
type Submission = {
  sessionId: string;
  questionId: string;
  actor: AnswerActor;
};

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxManifest = 16 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;
const hash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

export function sameAnswerActor(expected: AnswerActor, value: unknown) {
  return (
    isRecord(value) &&
    expected.host === value.host &&
    expected.conversationId === value.conversationId &&
    expected.dispatcher === value.dispatcher
  );
}

export function matchingReceipt(
  answer: import("./question.ts").CallerQuestionAnswer,
  input: import("./question.ts").QuestionAnswerInput,
  files: File[],
  actor: AnswerActor,
) {
  const { choices, text, other, comment, attachments, messageId, receiptId } =
    answer;
  if (
    answer.autoApplied ||
    answer.answerer !== `${actor.host}:${actor.conversationId}`
  )
    return;
  if (
    JSON.stringify(input) !== JSON.stringify({ choices, text, other, comment })
  )
    return;
  if (
    attachments.length !== files.length ||
    !files.every(
      ({ name, data }, index) =>
        name === attachments[index].name &&
        hash(Buffer.from(data, "base64")) === attachments[index].id,
    )
  )
    return;
  return receiptId ?? messageId;
}

function submissionPath(session: string, id: string) {
  if (!uuid.test(session) || !uuid.test(id))
    throw new Error("Invalid attachment submission ID.");
  return join(taubeHome(), "submissions", session, id);
}

export async function stageSubmission(binding: Submission, files: File[]) {
  if (!files.length) return undefined;
  if (files.length > 4)
    throw new Error("At most four attachments are allowed.");
  let total = 0;
  const encoded = files.map(({ name, data }) => {
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > attachmentLimit || Buffer.byteLength(name) > 255)
      throw new Error("Attachment submission exceeds its limits.");
    total += bytes.length;
    checkAttachmentTotal(total);
    return {
      bytes,
      metadata: {
        name,
        sha256: hash(bytes),
        mimeType: attachmentMime(bytes),
        size: bytes.length,
      },
    };
  });
  const content = JSON.stringify({
    ...binding,
    owner: await currentOwner(),
    files: encoded.map(({ metadata }) => metadata),
  });
  if (Buffer.byteLength(content) > maxManifest)
    throw new Error("Attachment manifest is too large.");
  const id = randomUUID();
  const path = submissionPath(binding.sessionId, id);
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  await mkdir(path, { mode: 0o700 });
  try {
    // Record ownership before payload writes so prune can identify a submitter
    // killed while copying bytes. The broker still verifies every payload.
    await writeFile(join(path, "manifest.json"), content, {
      flag: "wx",
      mode: 0o600,
    });
    const payloads = new Map(
      encoded.map(({ metadata, bytes }) => [metadata.sha256, bytes]),
    );
    for (const [digest, bytes] of payloads)
      await writeFile(join(path, digest), bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    await removeSubmission(binding.sessionId, id);
    throw error;
  }
  return id;
}

function submissionFiles(binding: Submission, value: unknown): unknown[] {
  if (
    !isRecord(value) ||
    binding.sessionId !== value.sessionId ||
    binding.questionId !== value.questionId ||
    !sameAnswerActor(binding.actor, value.actor) ||
    !Array.isArray(value.files) ||
    value.files.length > 4
  )
    throw new Error("Attachment submission is outside the question scope.");
  return value.files;
}

export async function readSubmission(
  binding: Submission,
  id?: string,
): Promise<File[]> {
  if (!id) return [];
  const path = submissionPath(binding.sessionId, id);
  const manifest = await readBounded(
    join(path, "manifest.json"),
    path,
    maxManifest,
  );
  const files = [];
  let total = 0;
  for (const entry of submissionFiles(
    binding,
    JSON.parse(manifest.toString("utf8")),
  )) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      Buffer.byteLength(entry.name) > 255 ||
      typeof entry.sha256 !== "string" ||
      !digestPattern.test(entry.sha256) ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > attachmentLimit
    )
      throw new Error("Invalid attachment submission.");
    total += entry.size;
    checkAttachmentTotal(total);
    const bytes = await readBounded(join(path, entry.sha256), path, entry.size);
    if (
      hash(bytes) !== entry.sha256 ||
      attachmentMime(bytes) !== entry.mimeType
    )
      throw new Error("Attachment submission failed verification.");
    files.push({ name: entry.name, data: bytes.toString("base64") });
  }
  return files;
}

export async function removeSubmission(sessionId: string, id: string) {
  const path = submissionPath(sessionId, id);
  const entries = await readdir(path);
  for (const name of entries) {
    if (name === "manifest.json") continue;
    if (!digestPattern.test(name))
      throw new Error("Unexpected attachment submission entry.");
    await rm(join(path, name), { force: true });
  }
  if (entries.includes("manifest.json"))
    await rm(join(path, "manifest.json"), { force: true });
  await rmdir(path);
}
