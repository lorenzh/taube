// Stores bounded attachments by content hash and renders agent content blocks.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ContentBlock,
  PromptCapabilities,
} from "@agentclientprotocol/sdk";
import { taubeHome } from "../home.ts";
import type { QuestionAttachment } from "./question.ts";

export const attachmentLimit = 10 * 1024 * 1024;
export const attachmentTotalLimit = 20 * 1024 * 1024;
export function checkAttachmentTotal(size: number) {
  if (size > attachmentTotalLimit)
    throw new Error("Attachments exceed 20 MiB in total.");
}
const hashPattern = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9-]{36}$/i;

function directory(id: string) {
  if (!uuid.test(id)) throw new Error("Invalid session ID.");
  return join(taubeHome(), "attachments", id);
}

function attachmentPath(id: string, hash: string) {
  if (!hashPattern.test(hash)) throw new Error("Invalid attachment ID.");
  return join(directory(id), hash);
}

export function attachmentMime(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")))
    return "image/jpeg";
  if (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WAVE"
  )
    return "audio/wav";
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-")
    return "application/pdf";
  if (
    bytes.subarray(0, 3).toString("ascii") === "ID3" ||
    (bytes[0] === 255 &&
      (bytes[1] & 0xe6) === 0xe2 &&
      (bytes[2] & 0xf0) !== 0xf0)
  )
    return "audio/mpeg";
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new Error("Unsupported attachment MIME type.");
  return "text/plain";
}

function assertInside(directory: string, path: string) {
  const rel = relative(directory, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error("Attachment must be inside the worktree.");
}

async function rejectSymlinks(path: string, root: string) {
  const relativePath = relative(root, path);
  let current = root;
  for (const component of relativePath.split(sep)) {
    current = join(current, component);
    if ((await lstat(current)).isSymbolicLink())
      throw new Error(
        "Attachment must use a regular path inside the worktree without symlinks.",
      );
  }
}

export async function readAttachmentSource(path: string, cwd?: string) {
  const requested = resolve(cwd ?? ".", path);
  const root = cwd && (await realpath(cwd));
  const source =
    root && cwd ? resolve(root, relative(resolve(cwd), requested)) : requested;
  if (root) {
    assertInside(root, source);
    await rejectSymlinks(source, root);
  }
  const bytes = await readBounded(source, root);
  attachmentMime(bytes);
  return bytes;
}

export async function readBounded(
  path: string,
  root?: string,
  limit = attachmentLimit,
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    // Resolve the opened descriptor on Linux to catch parent swaps
    // between checking a worktree path and opening the file.
    if (root) {
      const opened =
        process.platform === "linux" ? `/proc/self/fd/${file.fd}` : path;
      assertInside(root, await realpath(opened));
    }
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit)
      throw new Error("Attachment must be a regular file of at most 10 MiB.");
    const buffer = Buffer.alloc(Math.min(limit, stat.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stat.size)
      throw new Error("Attachment size changed during verification.");
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

export async function storeAttachment(
  session: string,
  name: string,
  bytes: Buffer,
) {
  if (bytes.length > attachmentLimit)
    throw new Error("Attachment is larger than 10 MiB.");
  const id = createHash("sha256").update(bytes).digest("hex");
  const mimeType = attachmentMime(bytes);
  await mkdir(directory(session), { mode: 0o700, recursive: true });
  const path = attachmentPath(session, id);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  const stored = await readStoredAttachment(session, id);
  const parent = await open(directory(session), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
  return { id, name: basename(name), mimeType, size: stored.length };
}

export async function readStoredAttachment(session: string, id: string) {
  return (await verifiedAttachment(session, id)).bytes;
}

async function verifiedAttachment(session: string, id: string) {
  const primary = attachmentPath(session, id);
  let path = primary;
  let bytes: Buffer;
  try {
    bytes = await readBounded(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    path = join(taubeHome(), "sessions", session, "attachments", id);
    bytes = await readBounded(path);
  }
  if (createHash("sha256").update(bytes).digest("hex") !== id)
    throw new Error("Stored attachment digest does not match its ID.");
  return { path, bytes };
}

export async function storeCalleeAttachments(
  session: string,
  cwd: string,
  paths: string[],
) {
  const files = [];
  let total = 0;
  for (const path of paths) {
    const bytes = await readAttachmentSource(path, cwd);
    total += bytes.length;
    checkAttachmentTotal(total);
    files.push({ name: basename(path), bytes });
  }
  return Promise.all(
    files.map(({ name, bytes }) => storeAttachment(session, name, bytes)),
  );
}

export async function attachmentContent(
  session: string,
  attachment: QuestionAttachment,
  capabilities?: PromptCapabilities,
): Promise<ContentBlock> {
  const { id, name, mimeType, size } = attachment;
  const { path, bytes } = await verifiedAttachment(session, id);
  const uri = pathToFileURL(path).href;
  if (bytes.length > 128 * 1024)
    return { type: "resource_link", uri, mimeType, name, size };
  if (mimeType.startsWith("image/") && capabilities?.image)
    return { type: "image", mimeType, data: bytes.toString("base64"), uri };
  if (mimeType.startsWith("audio/") && capabilities?.audio)
    return { type: "audio", mimeType, data: bytes.toString("base64") };
  if (mimeType === "text/plain" && capabilities?.embeddedContext)
    return {
      type: "resource",
      resource: { uri, mimeType, text: bytes.toString("utf8") },
    };
  return { type: "resource_link", uri, mimeType, name, size };
}
