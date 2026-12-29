// Receiver continuity is independent of the SSH host name and survives CLI upgrades.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { DispatchError } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";
import { withFileLock } from "../session-lease.ts";

export const replayCapability = "request-replay-v1";
export const routeFenceCapability = "request-route-fence-v1";
export const validReceiverHomeId = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    id,
  );

// Why identity verification failed. #288 needs a failed bootstrap, broken
// continuity and an unreadable home to stay apart from an older receiver.
export type ReceiverHomeReason =
  | "identity_malformed"
  | "identity_lost"
  | "identity_mismatch"
  | "identity_unreadable";

export function receiverHomeError(
  reason?: ReceiverHomeReason,
  cause?: unknown,
) {
  return new DispatchError(
    "The original receiver home could not be verified.",
    { code: "receiver_home_unverified" },
    { reason, cause },
  );
}

export function receiverHomeReason(error: unknown) {
  const reason = error instanceof DispatchError ? error.reason : undefined;
  return (reason ?? "identity_unreadable") as ReceiverHomeReason;
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

export async function syncDirectory(path: string) {
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function durableDirectory(path: string) {
  try {
    await mkdir(path, { mode: 0o700 });
    await syncDirectory(dirname(path));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      await syncDirectory(dirname(path));
      return;
    }
    if (code !== "ENOENT") throw error;
    await durableDirectory(dirname(path));
    await durableDirectory(path);
  }
}

export async function durableJson(
  path: string,
  value: unknown,
  exclusive = false,
) {
  const parent = dirname(path);
  await durableDirectory(parent);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await (exclusive ? link : rename)(temp, path);
    await syncDirectory(parent);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readPrivateJson(path: string): Promise<unknown> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(missing);
  if (!file) return;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.mode & 0o077 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw receiverHomeError("identity_malformed");
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

function identityPaths() {
  const dir = join(taubeHome(), "receiver-identity");
  return {
    dir,
    intent: join(dir, "intent.json"),
    identity: join(dir, "identity.json"),
    complete: join(dir, "complete.json"),
  };
}

async function identityState(paths: ReturnType<typeof identityPaths>) {
  const dir = await lstat(paths.dir).catch(missing);
  if (dir && (!dir.isDirectory() || dir.mode & 0o077))
    throw receiverHomeError("identity_malformed");
  const complete = await readPrivateJson(paths.complete);
  const identity = await readPrivateJson(paths.identity);
  const intent = await readPrivateJson(paths.intent);
  if (complete !== undefined) {
    if (
      !validReceiverHomeId(complete) ||
      identity !== complete ||
      intent !== complete
    )
      throw receiverHomeError("identity_malformed");
    // Every read reverifies durability: an identity that cannot be fsynced
    // must not keep advertising identity-dependent capabilities.
    await syncDirectory(paths.dir);
    await syncDirectory(dirname(paths.dir));
    return { id: complete, candidate: undefined };
  }
  if (intent !== undefined) {
    if (
      !validReceiverHomeId(intent) ||
      (identity !== undefined && intent !== identity)
    )
      throw receiverHomeError("identity_malformed");
    return { candidate: intent, published: identity !== undefined };
  }
  const history = await readdir(
    join(taubeHome(), "request-registrations"),
  ).catch(missing);
  if (identity !== undefined) throw receiverHomeError("identity_malformed");
  if (history?.length) throw receiverHomeError("identity_lost");
  return {};
}

export async function receiverHomeId(provision = false) {
  const paths = identityPaths();
  try {
    if (!provision) return (await identityState(paths)).id;
    const before = await identityState(paths);
    if (before.id) return before.id;
    await durableDirectory(taubeHome());
    return await withFileLock(
      join(taubeHome(), "receiver-bootstrap.lock"),
      async () => {
        const current = await identityState(paths);
        if (current.id) return current.id;
        const id = current.candidate ?? randomUUID();
        if (!current.candidate) await durableJson(paths.intent, id, true);
        if (!current.published) await durableJson(paths.identity, id, true);
        await durableJson(paths.complete, id, true);
        return id;
      },
    );
  } catch (error) {
    if (error instanceof DispatchError) throw error;
    throw receiverHomeError("identity_unreadable", error);
  }
}

export async function verifyReceiverHome(expected: unknown) {
  if (!validReceiverHomeId(expected))
    throw receiverHomeError("identity_malformed");
  if ((await receiverHomeId()) !== expected)
    throw receiverHomeError("identity_mismatch");
}
