// Streams a remotely authorized attachment into a private file and verifies it before publication.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { attachmentLimit } from "../sessions/attachments.ts";
import { isRecord } from "../shared/record.ts";
import { prepareRelay, type SshHostConfig } from "../ssh.ts";

function downloadMetadata(value: unknown, id: string) {
  if (
    !isRecord(value) ||
    value.id !== id ||
    !/^[0-9a-f]{64}$/.test(id) ||
    typeof value.name !== "string" ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0 ||
    value.size > attachmentLimit
  )
    throw new Error("Invalid remote attachment metadata.");
  const name = basename(value.name);
  if (!name || name === "." || name === ".." || name.includes("\0"))
    throw new Error("Invalid remote attachment name.");
  return { name, size: value.size };
}

export async function receiveDownload(options: {
  directory: string;
  id: string;
  metadata: unknown;
  transfer: (sink: (stream: Readable) => Promise<void>) => Promise<number>;
}) {
  const { directory, id, metadata, transfer } = options;
  const { name, size } = downloadMetadata(metadata, id);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.taube-${randomUUID()}.tmp`);
  const hash = createHash("sha256");
  let length = 0;
  let complete = false;
  const check = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      length += chunk.length;
      if (length > size)
        return done(new Error("Remote attachment exceeds declared size."));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  const path = join(directory, name);
  try {
    const code = await transfer(async (stream) => {
      await pipeline(
        stream,
        check,
        createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      );
      complete = true;
    });
    if (code !== 0) return { code };
    if (!complete || length !== size || hash.digest("hex") !== id)
      throw new Error("Remote attachment failed size or digest verification.");
    await link(temporary, path);
    return { code, path };
  } finally {
    await rm(temporary, { force: true });
  }
}

type AttachmentRelay = {
  config: SshHostConfig;
  host: string;
  args: string[];
  env: Record<string, string>;
};

export async function downloadRemoteAttachment(
  { config, host, args, env }: AttachmentRelay,
  id: string,
  directory: string | undefined,
) {
  if (!directory) throw new Error("Supply -o DIR.");
  let metadata: unknown;
  const info = await prepareRelay(config, {
    host,
    argv: [...args, "--relay-attachment-info"],
    env,
    format: "json",
    receive: async (value: unknown) => {
      metadata = value;
    },
  });
  const status = await info();
  if (status !== 0) return { code: status, path: undefined };
  return receiveDownload({
    directory,
    id,
    metadata,
    transfer: async (sink) => {
      const bytes = await prepareRelay(config, {
        host,
        argv: [...args, "--relay-attachment-bytes"],
        env,
        format: { sink },
      });
      return bytes();
    },
  });
}
