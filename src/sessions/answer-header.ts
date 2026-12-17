// Authenticates the declared answer size before the broker reads the body.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const flag = 0x80000000;
const nonceBytes = 12;
const tagBytes = 16;
const receiptBytes = 16;
export const answerHeaderBytes = nonceBytes + tagBytes + receiptBytes;

export function isAnswerHeader(length: number) {
  return length >= flag;
}

export function frameWithAnswerHeader(
  key: Buffer,
  frame: Buffer,
  receipt: Buffer,
) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(frame.readUInt32BE() + flag);
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(length);
  const encrypted = Buffer.concat([cipher.update(receipt), cipher.final()]);
  return Buffer.concat([
    length,
    nonce,
    encrypted,
    cipher.getAuthTag(),
    frame.subarray(4),
  ]);
}

export function openAnswerHeader(key: Buffer, prefix: Buffer, header: Buffer) {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    header.subarray(0, nonceBytes),
  );
  decipher.setAAD(prefix);
  decipher.setAuthTag(header.subarray(-tagBytes));
  const receipt = Buffer.concat([
    decipher.update(header.subarray(nonceBytes, -tagBytes)),
    decipher.final(),
  ]);
  return { length: prefix.readUInt32BE() - flag, receipt };
}
