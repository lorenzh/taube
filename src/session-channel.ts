import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { taubeHome } from "./home.ts";
import {
  answerHeaderBytes,
  frameWithAnswerHeader,
  isAnswerHeader,
  openAnswerHeader,
} from "./sessions/answer-header.ts";
import type { AnswerActor } from "./sessions/answer-submission.ts";
import type { QuestionAnswerInput } from "./sessions/question.ts";

const maxTextBytes = 1024 * 1024;
const nonceBytes = 12;
const tagBytes = 16;
const receiptBytes = 16;
const uuidBytes = 36;
export const uuidPattern =
  /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const overhead = nonceBytes + tagBytes + receiptBytes;
const deadlineMs = 5_000;
// An interrupt header carries flags and the actor ahead of the prompt text.
const maxInterruptHeaderBytes = 4096;
const interruptHeaderOverhead = 1 + 4;
// Time after the grace period for a forced stop and its final records.
export const interruptCleanupMs = 15_000;
export const defaultInterruptTimeoutMs = 10_000;

export type FollowUp =
  | { type: "message"; text: string; answersQuestionId?: string }
  | { type: "compact" };
export type InterruptActor = {
  dispatcher: string | null;
  caller?: { host: string; conversationId: string };
};
export type InterruptRequest = {
  type: "interrupt";
  text: string;
  discardQueued: boolean;
  timeoutMs: number;
  actor: InterruptActor;
};
export type AnswerRequest = {
  type: "answer";
  questionId: string;
  input: QuestionAnswerInput;
  answerer: string;
  actor?: AnswerActor;
  submissionId?: string;
};
type SimpleRequest = FollowUp | { type: "stop" } | AnswerRequest;
type SessionRequest = SimpleRequest | InterruptRequest;
// Invalid UTF-8 keeps these control frames distinct from every text prompt.
const stopPayload = Buffer.from([0xff]);
const interruptMarker = 0xfe;
const answerMarker = 0xfd;
const interruptReplyByte = 4;

export type InterruptReply =
  | {
      status: "delivered";
      turn: number;
      interrupted: { turn: number; at: string };
      discarded: string[];
    }
  | { status: "queued"; interrupted: null }
  | { status: "forced_stop"; interrupted: { turn: number; at: string } }
  | {
      status: "error";
      code: "not_running" | "interrupt_pending" | "outcome_unknown";
      message?: string;
    };

const answerRejections = {
  forbidden: 4,
  conflict: 5,
  invalid_answer: 6,
  not_pending: 7,
  too_large: 8,
} as const;
type AnswerRejection = keyof typeof answerRejections;

type Acceptance =
  | boolean
  | "unsupported"
  | InterruptReply
  | { answerReceiptId: string }
  | { answerRejection: AnswerRejection };

function endpointPath(id: string) {
  if (!uuidPattern.test(id)) throw new Error("Expected a Taube session ID.");
  return join(taubeHome(), "channels", `${id}.json`);
}

export function questionEndpointPath(id: string) {
  if (!uuidPattern.test(id)) throw new Error("Expected a Taube session ID.");
  return join(taubeHome(), "questions", `${id}.json`);
}

async function checkDirectory(directory: string) {
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  )
    throw new Error(
      "The session channel directory must be private to the current user.",
    );
}

export async function removeQuestionEndpoint(id: string) {
  const path = questionEndpointPath(id);
  try {
    await checkDirectory(dirname(path));
    if ((await lstat(path)).isFile()) await rm(path, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function removeSessionEndpoint(id: string) {
  await rm(endpointPath(id), { force: true });
}

function validateText(text: string) {
  if (Buffer.byteLength(text) > maxTextBytes)
    throw new Error("Follow-up messages must be at most 1 MiB of UTF-8 text.");
  if (!text.trim())
    throw new Error("Follow-up messages require non-empty text.");
}

function decodeText(payload: Buffer) {
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(payload);
  validateText(text);
  return text;
}

function validTimeout(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 2_147_483_647
  );
}

function validActor(actor: unknown): actor is InterruptActor {
  if (!actor || typeof actor !== "object") return false;
  const { dispatcher, caller } = actor as Record<string, unknown>;
  if (dispatcher !== null && typeof dispatcher !== "string") return false;
  if (caller === undefined) return true;
  const fields = caller as Record<string, unknown> | null;
  return (
    typeof fields?.host === "string" &&
    typeof fields.conversationId === "string"
  );
}

function decodeInterrupt(payload: Buffer): InterruptRequest {
  const length = payload.readUInt32BE(1);
  if (length > maxInterruptHeaderBytes) throw new Error("Invalid interrupt.");
  const start = interruptHeaderOverhead;
  const header = JSON.parse(
    decodeText(payload.subarray(start, start + length)),
  );
  const { discardQueued, timeoutMs, actor } = header ?? {};
  if (
    typeof discardQueued !== "boolean" ||
    !validTimeout(timeoutMs) ||
    !validActor(actor)
  )
    throw new Error("Invalid interrupt.");
  const text = decodeText(payload.subarray(start + length));
  return { type: "interrupt", text, discardQueued, timeoutMs, actor };
}

function decodeRequest(payload: Buffer): SessionRequest {
  if (payload.equals(stopPayload)) return { type: "stop" };
  if (!payload.length) return { type: "compact" };
  if (payload[0] === interruptMarker && payload.length >= 5)
    return decodeInterrupt(payload);
  if (payload[0] === answerMarker) {
    if (payload.length > 65_537)
      throw new Error("Answer control frame is too large.");
    return { ...JSON.parse(decodeText(payload.subarray(1))), type: "answer" };
  }
  return { type: "message", text: decodeText(payload) };
}

function encodeInterrupt({ text, ...header }: InterruptRequest) {
  const json = Buffer.from(
    JSON.stringify({
      discardQueued: header.discardQueued,
      timeoutMs: header.timeoutMs,
      actor: header.actor,
    }),
  );
  if (json.length > maxInterruptHeaderBytes)
    throw new Error("The interrupt actor is too long.");
  const prefix = Buffer.alloc(interruptHeaderOverhead);
  prefix[0] = interruptMarker;
  prefix.writeUInt32BE(json.length, 1);
  return Buffer.concat([prefix, json, Buffer.from(text)]);
}

function replyBody(accepted: Acceptance) {
  if (typeof accepted === "object" && "answerRejection" in accepted)
    return [
      Buffer.from([answerRejections[accepted.answerRejection]]),
      Buffer.alloc(0),
    ];
  if (typeof accepted === "object" && "answerReceiptId" in accepted)
    return replyBody(true);
  if (typeof accepted === "object")
    return [
      Buffer.from([interruptReplyByte]),
      Buffer.from(JSON.stringify(accepted)),
    ];
  return [
    Buffer.from([accepted === "unsupported" ? 2 : Number(accepted)]),
    Buffer.alloc(0),
  ];
}

function acceptanceFrame(
  accepted: Acceptance,
  receipt: Buffer,
  messageId: string,
) {
  const [status, body] = replyBody(accepted);
  const id =
    typeof accepted === "object" && "answerReceiptId" in accepted
      ? accepted.answerReceiptId
      : messageId;
  return Buffer.concat([status, receipt, Buffer.from(id), body]);
}

// Reads one length-prefixed frame; "wait" asks for more data.
type IncomingFrame = {
  length?: number;
  answerPrefix?: Buffer;
  receipt?: Buffer;
};

function readFrameLength(
  socket: Socket,
  frame: IncomingFrame,
  answerKey?: Buffer,
) {
  if (frame.length !== undefined) return true;
  if (!frame.answerPrefix) {
    const header: Buffer | null = socket.read(4);
    if (!header) return false;
    const length = header.length === 4 ? header.readUInt32BE() : 0;
    if (answerKey && isAnswerHeader(length)) frame.answerPrefix = header;
    else frame.length = length;
  }
  if (answerKey && frame.answerPrefix) {
    const header: Buffer | null = socket.read(answerHeaderBytes);
    if (!header) return false;
    const decoded = openAnswerHeader(answerKey, frame.answerPrefix, header);
    frame.length = decoded.length;
    frame.receipt = decoded.receipt;
  }
  return true;
}

function readFrame(
  socket: Socket,
  frame: IncomingFrame,
  maximum: number,
  answerKey?: Buffer,
): Buffer | "wait" | "invalid" | { tooLarge: Buffer } {
  if (!readFrameLength(socket, frame, answerKey)) return "wait";
  const length = frame.length ?? 0;
  if (length > maximum && frame.receipt) return { tooLarge: frame.receipt };
  if (length < overhead || length > maximum) return "invalid";
  const bytes: Buffer | null = socket.read(length);
  if (!bytes) return "wait";
  return bytes.length === length ? bytes : "invalid";
}

function decryptFrame(key: Buffer, bytes: Buffer) {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    bytes.subarray(0, nonceBytes),
  );
  decipher.setAuthTag(bytes.subarray(-tagBytes));
  return Buffer.concat([
    decipher.update(bytes.subarray(nonceBytes, -tagBytes)),
    decipher.final(),
  ]);
}

function decodeChannelRequest(payload: Buffer, answerOnly: boolean) {
  const request = decodeRequest(payload);
  if ((request.type === "answer") !== answerOnly)
    throw new Error("Unexpected request type for session channel.");
  return request;
}

export async function openSessionChannel(
  id: string,
  accept: (
    request: SessionRequest,
    messageId: string,
  ) => Acceptance | Promise<Acceptance>,
  path = endpointPath(id),
  answerOnly = false,
) {
  const maximum = answerOnly
    ? 65_536 + 1 + overhead
    : maxTextBytes +
      overhead +
      maxInterruptHeaderBytes +
      interruptHeaderOverhead;
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkDirectory(directory);
  const key = randomBytes(32);
  const incoming = new Set<Socket>();
  let closing = false;
  const server = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    incoming.add(socket);
    let deadline = setTimeout(() => socket.destroy(), deadlineMs);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(deadline);
      incoming.delete(socket);
    });
    const frame: IncomingFrame = {};
    async function respond(bytes: Buffer) {
      const plain = decryptFrame(key, bytes);
      const receipt = plain.subarray(0, receiptBytes);
      if (frame.receipt && !frame.receipt.equals(receipt))
        throw new Error("Answer header and body receipts differ.");
      const request = decodeChannelRequest(
        plain.subarray(receiptBytes),
        answerOnly,
      );
      // Once accept runs, shutdown must allow this response to flush.
      incoming.delete(socket);
      if (request.type === "interrupt") {
        // The reply follows the grace period and a possible forced stop.
        clearTimeout(deadline);
        deadline = setTimeout(
          () => socket.destroy(),
          request.timeoutMs + interruptCleanupMs,
        );
      }
      const messageId = randomUUID();
      const accepted = !closing && (await accept(request, messageId));
      socket.end(acceptanceFrame(accepted, receipt, messageId), () =>
        socket.destroy(),
      );
    }

    async function readMessage() {
      try {
        const bytes = readFrame(
          socket,
          frame,
          maximum,
          answerOnly ? key : undefined,
        );
        if (bytes === "wait") return;
        if (bytes === "invalid") {
          socket.destroy();
          return;
        }
        socket.off("readable", readMessage);
        if (!Buffer.isBuffer(bytes)) {
          socket.end(
            acceptanceFrame(
              { answerRejection: "too_large" },
              bytes.tooLarge,
              randomUUID(),
            ),
            () => socket.destroy(),
          );
          return;
        }
        await respond(bytes);
      } catch {
        socket.destroy();
      }
    }
    socket.on("readable", readMessage);
  });
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  function stop() {
    closing = true;
    const stopped = new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    for (const socket of incoming) socket.destroy();
    return stopped;
  }

  const temporary = `${path}.${randomUUID()}.tmp`;
  let published = false;
  try {
    try {
      const { port } = server.address() as AddressInfo;
      await writeFile(
        temporary,
        JSON.stringify({
          port,
          key: key.toString("hex"),
          trackedReceipts: true,
          compactRequests: true,
          stopRequests: true,
          interruptRequests: true,
          ...(answerOnly && { answerHeader: true }),
        }),
        { mode: 0o600, flag: "wx" },
      );
      await link(temporary, path);
      published = true;
    } finally {
      await rm(temporary, { force: true });
    }
  } catch (error) {
    await stop();
    if (published) await rm(path, { force: true });
    throw error;
  }
  let stopped: Promise<void> | undefined;
  return {
    close() {
      stopped ??= Promise.all([stop(), rm(path, { force: true })]).then(
        () => {},
      );
      return stopped;
    },
  };
}

export class FollowUpReceiptUnknown extends Error {}

// These failures prove that the follow-up never entered the receiver's queue.
export class FollowUpNotAccepted extends Error {}

export class QuestionAnswerRejected extends FollowUpNotAccepted {
  readonly code: AnswerRejection;
  constructor(code: AnswerRejection) {
    super(`Question answer rejected (${code}).`);
    this.code = code;
  }
}

export class SessionChannelUnreachable extends FollowUpNotAccepted {}

export function sendSessionMessage(id: string, text: string) {
  return sendFollowUp(id, { type: "message", text });
}

export function compactSession(id: string) {
  return sendFollowUp(id, { type: "compact" });
}

export function stopSession(id: string, path = endpointPath(id)) {
  return sendFollowUp(id, { type: "stop" }, path);
}

type ReplyOutcome =
  | { accepted: true; messageId: string | undefined }
  | { accepted: false; error: Error };

// An unmatched reply has no outcome; closing the socket reports it unknown.
function replyOutcome(
  reply: Buffer,
  receipt: Buffer,
  tracked: boolean,
  request: SimpleRequest,
): ReplyOutcome | undefined {
  const length = 1 + receiptBytes + (tracked ? uuidBytes : 0);
  if (
    reply.length !== length ||
    !reply.subarray(1, 1 + receiptBytes).equals(receipt)
  )
    return;
  const messageId = tracked
    ? reply.toString("utf8", 1 + receiptBytes)
    : undefined;
  if (
    reply[0] === 1 &&
    (messageId === undefined || uuidPattern.test(messageId))
  )
    return { accepted: true, messageId };
  if (request.type === "answer") {
    const code = (Object.keys(answerRejections) as AnswerRejection[]).find(
      (name) => answerRejections[name] === reply[0],
    );
    if (code)
      return { accepted: false, error: new QuestionAnswerRejected(code) };
  }
  if (reply[0] === 0)
    return {
      accepted: false,
      error: new FollowUpNotAccepted(
        request.type === "stop"
          ? "Session declined the stop request."
          : "Session declined the follow-up message.",
      ),
    };
  if (reply[0] === 2 && request.type === "compact")
    return {
      accepted: false,
      error: new Error(
        "The adapter does not advertise /compact for this session.",
      ),
    };
}

type Endpoint = {
  port: number;
  key: Buffer;
  tracked: boolean;
  compactRequests: boolean;
  stopRequests: boolean;
  interruptRequests: boolean;
  answerHeader: boolean;
};

async function readEndpoint(
  id: string,
  closedMessage: string,
  path = endpointPath(id),
) {
  try {
    await checkDirectory(dirname(path));
    const endpoint = JSON.parse(await readFile(path, "utf8"));
    if (
      !Number.isInteger(endpoint.port) ||
      endpoint.port < 1 ||
      endpoint.port > 65535 ||
      typeof endpoint.key !== "string" ||
      !/^[\da-f]{64}$/.test(endpoint.key)
    )
      throw new SessionChannelUnreachable(closedMessage);
    const tracked = endpoint.trackedReceipts === true;
    return {
      port: endpoint.port,
      key: Buffer.from(endpoint.key, "hex"),
      tracked,
      stopRequests: endpoint.stopRequests === true && tracked,
      compactRequests: endpoint.compactRequests === true && tracked,
      interruptRequests: endpoint.interruptRequests === true && tracked,
      answerHeader: endpoint.answerHeader === true && tracked,
    } satisfies Endpoint;
  } catch {
    throw new SessionChannelUnreachable(closedMessage);
  }
}

function sealRequest(key: Buffer, payload: Buffer) {
  // A stale port can belong to another listener. Only the session owner can
  // decrypt the request and return its random receipt.
  const nonce = randomBytes(nonceBytes);
  const receipt = randomBytes(receiptBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([
    nonce,
    cipher.update(receipt),
    cipher.update(payload),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return { frame: Buffer.concat([length, body]), receipt };
}

export function sendQuestionAnswer(id: string, request: AnswerRequest) {
  return sendFollowUp(id, request, questionEndpointPath(id));
}

function requestPayload(request: SimpleRequest) {
  switch (request.type) {
    case "answer": {
      const json = JSON.stringify(request);
      if (Buffer.byteLength(json) > 65_536)
        throw new QuestionAnswerRejected("too_large");
      return Buffer.concat([Buffer.from([answerMarker]), Buffer.from(json)]);
    }
    case "message":
      return Buffer.from(request.text);
    case "stop":
      return stopPayload;
    case "compact":
      return Buffer.alloc(0);
  }
}

async function sendFollowUp(
  id: string,
  request: SimpleRequest,
  path = endpointPath(id),
) {
  const closedMessage =
    request.type === "stop"
      ? "Session is not accepting stop requests."
      : "Session is not accepting follow-up messages.";
  const unknownDelivery =
    request.type === "stop"
      ? "No stop receipt was received; acceptance is unknown."
      : "No queue receipt was received; delivery is unknown.";
  if (request.type === "message") validateText(request.text);
  const { port, key, tracked, compactRequests, stopRequests, answerHeader } =
    await readEndpoint(id, closedMessage, path);
  if (request.type === "compact" && !compactRequests)
    throw new Error("This session runner does not support compact requests.");

  if (request.type === "stop" && !stopRequests)
    throw new Error("This session runner does not support stop requests.");

  const payload = requestPayload(request);
  const { frame, receipt } = sealRequest(key, payload);
  const outgoing =
    request.type === "answer" && answerHeader
      ? frameWithAnswerHeader(key, frame, receipt)
      : frame;
  return new Promise<string | undefined>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const deadline = setTimeout(() => socket.destroy(), deadlineMs);
    let connected = false;
    socket.once("connect", () => {
      connected = true;
      socket.write(outgoing);
    });
    socket.on("readable", () => {
      // Older senders can still consume the original authenticated prefix.
      // Older receivers return only that prefix and cannot attest to an ID.
      const reply: Buffer | null = socket.read(
        1 + receiptBytes + (tracked ? uuidBytes : 0),
      );
      if (!reply) return;
      const outcome = replyOutcome(reply, receipt, tracked, request);
      if (outcome?.accepted) resolve(outcome.messageId);
      else if (outcome) reject(outcome.error);
      socket.destroy();
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        !connected && error.code === "ECONNREFUSED"
          ? new SessionChannelUnreachable(closedMessage)
          : new FollowUpReceiptUnknown(unknownDelivery),
      );
    });
    socket.once("close", () => {
      clearTimeout(deadline);
      reject(new FollowUpReceiptUnknown(unknownDelivery));
    });
  });
}

// The runner does not advertise interrupts. Nothing was sent to it.
export class InterruptUnsupported extends Error {}

export class InterruptOutcomeUnknown extends Error {}

function interruptReply(reply: Buffer, receipt: Buffer) {
  const prefix = 1 + receiptBytes + uuidBytes;
  if (
    reply.length < prefix ||
    !reply.subarray(1, 1 + receiptBytes).equals(receipt)
  )
    return;
  const messageId = reply.toString("utf8", 1 + receiptBytes, prefix);
  if (!uuidPattern.test(messageId)) return;
  if (reply[0] === 0 && reply.length === prefix)
    return { messageId, reply: undefined };
  if (reply[0] !== interruptReplyByte) return;
  try {
    const parsed = JSON.parse(reply.toString("utf8", prefix));
    if (parsed && typeof parsed.status === "string")
      return { messageId, reply: parsed as InterruptReply };
  } catch {
    // An unparsable reply leaves the outcome unknown.
  }
}

export async function interruptSession(
  id: string,
  request: Omit<InterruptRequest, "type">,
) {
  const closedMessage = "Session is not accepting interrupts.";
  const unknown = "No interrupt receipt was received; the outcome is unknown.";
  validateText(request.text);
  const { port, key, interruptRequests } = await readEndpoint(
    id,
    closedMessage,
  );
  if (!interruptRequests)
    throw new InterruptUnsupported(
      "This session runner does not support interrupts.",
    );
  const { frame, receipt } = sealRequest(
    key,
    encodeInterrupt({ type: "interrupt", ...request }),
  );
  return new Promise<{ messageId: string; reply?: InterruptReply }>(
    (resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      const deadline = setTimeout(
        () => socket.destroy(),
        deadlineMs + request.timeoutMs + interruptCleanupMs,
      );
      const chunks: Buffer[] = [];
      let connected = false;
      socket.once("connect", () => {
        connected = true;
        socket.write(frame);
      });
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.once("end", () => {
        const outcome = interruptReply(Buffer.concat(chunks), receipt);
        if (outcome) resolve(outcome);
        socket.destroy();
      });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        reject(
          !connected && error.code === "ECONNREFUSED"
            ? new SessionChannelUnreachable(closedMessage)
            : new InterruptOutcomeUnknown(unknown),
        );
      });
      socket.once("close", () => {
        clearTimeout(deadline);
        reject(new InterruptOutcomeUnknown(unknown));
      });
    },
  );
}
