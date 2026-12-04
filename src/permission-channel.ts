import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { createSocket } from "node:dgram";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallerIdentity } from "./caller.ts";
import type {
  CallerPermissions,
  PermissionCommand,
} from "./caller-permissions.ts";
import { taubeHome } from "./home.ts";
import { uuidPattern } from "./session-channel.ts";
import { permissionWorkerIsGone } from "./sessions.ts";

export function permissionDescriptorName(
  id: string,
  caller: CallerIdentity,
  dispatcher: string | null,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([id, caller.host, caller.conversationId, dispatcher]),
    )
    .digest("hex");
}

// A fresh key binds each live endpoint to one dispatch. The scope selects
// its private descriptor even when two conversations share a dispatcher.
async function endpoint(
  id: string,
  caller: CallerIdentity,
  dispatcher: string | null,
  create: boolean,
) {
  if (!uuidPattern.test(id)) throw new Error("Expected a Taube session ID.");
  const dir = join(taubeHome(), "permissions");
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (
    !stat.isDirectory() ||
    (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  )
    throw new Error("The permission channel directory must be private.");
  const scope = permissionDescriptorName(id, caller, dispatcher);
  return { path: join(dir, scope), scope };
}

function seal(key: Buffer, direction: string, value: object) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(direction));
  return Buffer.concat([
    nonce,
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function unseal(key: Buffer, direction: string, packet: Buffer) {
  const cipher = createDecipheriv("aes-256-gcm", key, packet.subarray(0, 12));
  cipher.setAAD(Buffer.from(direction));
  cipher.setAuthTag(packet.subarray(-16));
  return JSON.parse(
    Buffer.concat([
      cipher.update(packet.subarray(12, -16)),
      cipher.final(),
    ]).toString("utf8"),
  );
}

export async function openPermissionChannel(
  id: string,
  caller: CallerIdentity,
  dispatcher: string | null,
  pending: CallerPermissions,
) {
  const { path, scope } = await endpoint(id, caller, dispatcher, true);
  const key = randomBytes(32);
  const socket = createSocket("udp4");
  socket.on("message", (packet, peer) => {
    if (packet.length > 1024) return;
    try {
      const { receipt, command } = unseal(key, `request-${scope}`, packet);
      if (typeof receipt !== "string" || !uuidPattern.test(receipt)) return;
      const result = pending.handle(command) ?? null;
      socket.send(
        seal(key, `response-${scope}`, { receipt, result }),
        peer.port,
        peer.address,
        () => {},
      );
    } catch {
      // Ignore unauthenticated and malformed packets.
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", () => {
      socket.off("error", reject);
      resolve();
    });
  });
  socket.on("error", () => pending.close());
  try {
    await writeFile(
      path,
      JSON.stringify({ port: socket.address().port, key: key.toString("hex") }),
      { mode: 0o600, flag: "wx" },
    );
  } catch (error) {
    socket.close();
    throw error;
  }
  return {
    async close() {
      pending.close();
      socket.close();
      await rm(path, { force: true });
    },
  };
}

export async function permissionCommand(
  id: string,
  caller: CallerIdentity,
  dispatcher: string | null,
  command: PermissionCommand,
) {
  let scope: string;
  let port: number;
  let key: Buffer;
  try {
    const descriptorPath = await endpoint(id, caller, dispatcher, false);
    scope = descriptorPath.scope;
    const descriptor = JSON.parse(await readFile(descriptorPath.path, "utf8"));
    if (
      !Number.isInteger(descriptor.port) ||
      descriptor.port < 1 ||
      descriptor.port > 65535 ||
      typeof descriptor.key !== "string" ||
      !/^[0-9a-f]{64}$/.test(descriptor.key)
    )
      throw new Error();
    port = descriptor.port;
    key = Buffer.from(descriptor.key, "hex");
  } catch {
    throw new Error(
      "No live permission channel in this caller and dispatcher scope.",
    );
  }
  if (await permissionWorkerIsGone(id, caller, dispatcher))
    throw new Error("The session worker is no longer running.");
  const socket = createSocket("udp4");
  const receipt = randomUUID();
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("No permission receipt received.")),
        2000,
      );
      socket.once("close", () => clearTimeout(timer));
      socket.once("error", reject);
      socket.on("message", (packet) => {
        try {
          const reply = unseal(key, `response-${scope}`, packet);
          if (reply.receipt !== receipt) return;
          if (reply.result) resolve(reply.result);
          else reject(new Error("Permission decision was not accepted."));
        } catch {
          /* Ignore unauthenticated replies. */
        }
      });
      socket.send(
        seal(key, `request-${scope}`, { receipt, command }),
        port,
        "127.0.0.1",
        (err) => {
          if (err) reject(err);
        },
      );
    });
  } finally {
    socket.close();
  }
}
