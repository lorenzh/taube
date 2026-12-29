// Encodes the SSH upload stream. The receiving broker still enforces its smaller file limit.
import { createHash } from "node:crypto";
import { isRecord } from "../shared/record.ts";
import {
  attachmentLimit,
  attachmentMime,
  attachmentTotalLimit,
  checkAttachmentTotal,
} from "./attachments.ts";

type File = { name: string; data: string };
const headerLimit = 4096;
export const uploadLimit = attachmentTotalLimit + 4 * (headerLimit + 4);
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

export function encodeAttachments(files: File[]) {
  if (files.length > 4) throw new Error("Too many attachments.");
  checkAttachmentTotal(
    files.reduce(
      (sum, file) => sum + Buffer.byteLength(file.data, "base64"),
      0,
    ),
  );
  return Buffer.concat(
    files.flatMap(({ name, data }) => {
      const payload = Buffer.from(data, "base64");
      const header = Buffer.from(
        JSON.stringify({
          name,
          mimeType: attachmentMime(payload),
          sizeBytes: payload.length,
          sha256: digest(payload),
        }),
      );
      if (header.length > headerLimit || payload.length > attachmentLimit)
        throw new Error("Attachment frame exceeds its limit.");
      const size = Buffer.alloc(4);
      size.writeUInt32BE(header.length);
      return [size, header, payload];
    }),
  );
}

function frameHeader(bytes: Buffer) {
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    Buffer.byteLength(value.name) > 255 ||
    typeof value.sizeBytes !== "number" ||
    !Number.isSafeInteger(value.sizeBytes) ||
    value.sizeBytes < 0 ||
    value.sizeBytes > attachmentLimit
  )
    throw new Error("Invalid attachment frame header.");
  return {
    name: value.name,
    mimeType: value.mimeType,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
  };
}

export function decodeAttachments(buffer: Buffer): File[] {
  const files: File[] = [];
  let offset = 0;
  let total = 0;
  while (offset < buffer.length) {
    if (files.length === 4 || buffer.length - offset < 4)
      throw new Error("Invalid attachment frame boundary.");
    const length = buffer.readUInt32BE(offset);
    const start = offset + 4;
    if (length < 1 || length > headerLimit || start + length > buffer.length)
      throw new Error("Invalid attachment frame length.");
    const header = frameHeader(buffer.subarray(start, start + length));
    total += header.sizeBytes;
    checkAttachmentTotal(total);
    const end = start + length + header.sizeBytes;
    const payload = buffer.subarray(start + length, end);
    if (
      end > buffer.length ||
      digest(payload) !== header.sha256 ||
      attachmentMime(payload) !== header.mimeType
    )
      throw new Error(
        "Attachment frame failed size, digest or MIME verification.",
      );
    files.push({ name: header.name, data: payload.toString("base64") });
    offset = end;
  }
  return files;
}
