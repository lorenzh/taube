import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { taubeHome } from "./home.ts";

const maxTextBytes = 1024 * 1024;
const nonceBytes = 12;
const tagBytes = 16;
const receiptBytes = 16;
const uuidBytes = 36;
export const uuidPattern =
  /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const overhead = nonceBytes + tagBytes + receiptBytes;
const deadlineMs = 5_000;

export type FollowUp = { type: "message"; text: string } | { type: "compact" };
type SessionRequest = FollowUp | { type: "stop" };
// Invalid UTF-8 keeps this control frame distinct from every text prompt.
const stopPayload = Buffer.from([0xff]);

type Acceptance = boolean | "unsupported";

function endpointPath(id: string) {
  if (!uuidPattern.test(id)) throw new Error("Expected a Taube session ID.");
  return join(taubeHome(), "channels", `${id}.json`);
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

export async function removeSessionEndpoint(id: string) {
  await rm(endpointPath(id), { force: true });
}

function validateText(text: string) {
  if (Buffer.byteLength(text) > maxTextBytes)
    throw new Error("Follow-up messages must be at most 1 MiB of UTF-8 text.");
  if (!text.trim())
    throw new Error("Follow-up messages require non-empty text.");
}

function decodeRequest(payload: Buffer): SessionRequest {
  if (payload.equals(stopPayload)) return { type: "stop" };
  if (!payload.length) return { type: "compact" };
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(payload);
  validateText(text);
  return { type: "message", text };
}

// Reads one length-prefixed frame; "wait" asks for more data.
function readFrame(
  socket: Socket,
  frame: { length?: number },
): Buffer | "wait" | "invalid" {
  if (frame.length === undefined) {
    const header: Buffer | null = socket.read(4);
    if (!header) return "wait";
    frame.length = header.length === 4 ? header.readUInt32BE() : 0;
    if (frame.length < overhead || frame.length > maxTextBytes + overhead)
      return "invalid";
  }
  const bytes: Buffer | null = socket.read(frame.length);
  if (!bytes) return "wait";
  return bytes.length === frame.length ? bytes : "invalid";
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

export async function openSessionChannel(
  id: string,
  accept: (
    request: SessionRequest,
    messageId: string,
  ) => Acceptance | Promise<Acceptance>,
) {
  const path = endpointPath(id);
  const directory = join(taubeHome(), "channels");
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
    const deadline = setTimeout(() => socket.destroy(), deadlineMs);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(deadline);
      incoming.delete(socket);
    });
    const frame: { length?: number } = {};
    async function readMessage() {
      const bytes = readFrame(socket, frame);
      if (bytes === "wait") return;
      if (bytes === "invalid") {
        socket.destroy();
        return;
      }
      socket.off("readable", readMessage);
      try {
        const plain = decryptFrame(key, bytes);
        const request = decodeRequest(plain.subarray(receiptBytes));
        // Once accept runs, shutdown must allow this response to flush.
        incoming.delete(socket);
        const messageId = randomUUID();
        const accepted = !closing && (await accept(request, messageId));
        socket.end(
          Buffer.concat([
            Buffer.from([accepted === "unsupported" ? 2 : Number(accepted)]),
            plain.subarray(0, receiptBytes),
            Buffer.from(messageId),
          ]),
          () => socket.destroy(),
        );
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

// These failures prove that the follow-up never entered the receiver's queue.
export class FollowUpNotAccepted extends Error {}

export class SessionChannelUnreachable extends FollowUpNotAccepted {}

export function sendSessionMessage(id: string, text: string) {
  return sendFollowUp(id, { type: "message", text });
}

export function compactSession(id: string) {
  return sendFollowUp(id, { type: "compact" });
}

export function stopSession(id: string) {
  return sendFollowUp(id, { type: "stop" });
}

type ReplyOutcome =
  | { accepted: true; messageId: string | undefined }
  | { accepted: false; error: Error };

// An unmatched reply has no outcome; closing the socket reports it unknown.
function replyOutcome(
  reply: Buffer,
  receipt: Buffer,
  tracked: boolean,
  request: SessionRequest,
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

async function sendFollowUp(id: string, request: SessionRequest) {
  const closedMessage =
    request.type === "stop"
      ? "Session is not accepting stop requests."
      : "Session is not accepting follow-up messages.";
  const unknownDelivery =
    request.type === "stop"
      ? "No stop receipt was received; acceptance is unknown."
      : "No queue receipt was received; delivery is unknown.";
  const path = endpointPath(id);
  if (request.type === "message") validateText(request.text);
  let port: number;
  let key: Buffer;
  let tracked: boolean;
  let compactRequests: boolean;
  let stopRequests: boolean;
  try {
    await checkDirectory(join(taubeHome(), "channels"));
    const endpoint = JSON.parse(await readFile(path, "utf8"));
    if (
      !Number.isInteger(endpoint.port) ||
      endpoint.port < 1 ||
      endpoint.port > 65535 ||
      typeof endpoint.key !== "string" ||
      !/^[\da-f]{64}$/.test(endpoint.key)
    )
      throw new SessionChannelUnreachable(closedMessage);
    port = endpoint.port;
    key = Buffer.from(endpoint.key, "hex");
    tracked = endpoint.trackedReceipts === true;
    stopRequests = endpoint.stopRequests === true && tracked;
    compactRequests = endpoint.compactRequests === true && tracked;
  } catch {
    throw new SessionChannelUnreachable(closedMessage);
  }
  if (request.type === "compact" && !compactRequests)
    throw new Error("This session runner does not support compact requests.");

  if (request.type === "stop" && !stopRequests)
    throw new Error("This session runner does not support stop requests.");

  // A stale port can belong to another listener. Only the session owner can
  // decrypt the request and return its random receipt.
  const nonce = randomBytes(nonceBytes);
  const receipt = randomBytes(receiptBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const payload =
    request.type === "message"
      ? Buffer.from(request.text)
      : request.type === "stop"
        ? stopPayload
        : Buffer.alloc(0);
  const body = Buffer.concat([
    nonce,
    cipher.update(receipt),
    cipher.update(payload),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return new Promise<string | undefined>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const deadline = setTimeout(() => socket.destroy(), deadlineMs);
    let connected = false;
    socket.once("connect", () => {
      connected = true;
      socket.write(Buffer.concat([length, body]));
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
          : new Error(unknownDelivery),
      );
    });
    socket.once("close", () => {
      clearTimeout(deadline);
      reject(new Error(unknownDelivery));
    });
  });
}
