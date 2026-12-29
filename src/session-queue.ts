import { watch } from "node:fs";
import { link, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRecord } from "./contract.ts";
import { taubeHome } from "./home.ts";
import { withFileLock, withSessionLock } from "./session-lease.ts";
import {
  adapterIsGone,
  deriveOrphan,
  isTerminal,
  ownerState,
  persistOrphan,
  publishJson,
  type StoredSession,
  sessionsDirectory,
} from "./sessions.ts";
import type { Target } from "./targets.ts";

type Slot = {
  sessionId: string;
  owner: StoredSession["owner"];
  adapter: Exclude<SessionRecord["adapterProcess"], undefined>;
};
type Ticket = { sessionId: string; target: string; seq: number };
export type QueuePosition = { position: number; pool: string };
export class QueueTimeout extends Error {}
const pool = () => join(taubeHome(), "slots", "local");
const queue = () => join(taubeHome(), "queue", "local");

async function optional<T>(operation: Promise<T>) {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
async function json<T>(path: string): Promise<T | undefined> {
  const value = await optional(readFile(path, "utf8"));
  return value === undefined ? undefined : JSON.parse(value);
}

function positive(value: unknown, key: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`${key} must be a positive integer.`);
  return value;
}
export function queueTimeout(value?: string, flag = "--queue-timeout-ms") {
  if (value !== undefined)
    return positive(/^\d+$/.test(value) ? Number(value) : NaN, flag);
}
export function queuePoolKey(
  target: Pick<Target, "typedId" | "id" | "registryId">,
  limits: ReadonlyMap<string, number>,
) {
  return (
    [target.typedId, target.id, target.registryId].find(
      (id) => id !== undefined && limits.has(id),
    ) ?? target.id
  );
}
export async function sessionLimits(target: Target, override?: number) {
  const config =
    (await json<Record<string, unknown>>(join(taubeHome(), "config.json"))) ??
    {};
  const global =
    config.maxSessions === undefined
      ? undefined
      : positive(config.maxSessions, "maxSessions");
  const targets = new Map<string, number>();
  const entries = config.maxSessionsPerTarget;
  if (entries !== undefined) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries))
      throw new Error("maxSessionsPerTarget must be an object.");
    for (const [key, value] of Object.entries(entries))
      targets.set(key, positive(value, `maxSessionsPerTarget.${key}`));
  }
  const key = queuePoolKey(target, targets);
  const timeout =
    config.queueTimeoutMs === undefined
      ? undefined
      : positive(config.queueTimeoutMs, "queueTimeoutMs");
  return global || targets.has(key)
    ? { global, targets, key, timeout: override ?? timeout }
    : undefined;
}

async function slots() {
  const found = new Map<string, Slot>();
  for (const dir of (await optional(
    readdir(pool(), { withFileTypes: true }),
  )) ?? []) {
    if (!dir.isDirectory()) continue;
    const directory = join(pool(), dir.name);
    for (const name of await readdir(directory)) {
      if (!/^\d+$/.test(name)) continue;
      const path = join(directory, name);
      const slot = await json<Slot>(path);
      if (slot) found.set(path, slot);
    }
  }
  return found;
}
export async function holdsSlot(id: string) {
  for (const slot of (await slots()).values())
    if (slot.sessionId === id) return true;
  return false;
}
async function release(
  path: string,
  id: string,
  check?: () => Promise<boolean>,
) {
  await withFileLock(`${path}.lock`, async () => {
    if (
      (await json<Slot>(path))?.sessionId === id &&
      (!check || (await check()))
    )
      await rm(path);
  });
}
export async function forceRelease(path: string, id: string) {
  for (const [slotPath, slot] of await slots()) {
    if (slot.sessionId !== id) continue;
    await release(slotPath, id, async () => {
      const current = await json<StoredSession>(path);
      return current?.session.id === id && isTerminal(current.session.status);
    });
  }
}
async function records() {
  const found = new Map<string, { path: string; record: StoredSession }>();
  for (const name of (await optional(readdir(sessionsDirectory()))) ?? []) {
    if (!name.endsWith(".json")) continue;
    const path = join(sessionsDirectory(), name);
    const record = await json<StoredSession>(path);
    if (record) found.set(record.session.id, { path, record });
  }
  return found;
}
type Records = Awaited<ReturnType<typeof records>>;
async function reclaim(path: string, all: Records) {
  const occupant = await json<Slot>(path);
  if (!occupant) return true;
  const entry = all.get(occupant.sessionId);
  if (entry && !isTerminal(entry.record.session.status)) {
    if (!(await deriveOrphan(entry.record))) return false;
    await persistOrphan(entry.path, occupant.sessionId);
    const disk = await json<StoredSession>(entry.path);
    if (
      disk?.session.id === occupant.sessionId &&
      !isTerminal(disk.session.status)
    )
      return false;
  }
  const latest = await json<Slot>(path);
  if (!latest) return true;
  if (
    latest.sessionId !== occupant.sessionId ||
    !(await adapterIsGone(latest.owner, latest.adapter, false))
  )
    return false;
  await rm(path);
  return true;
}

async function tickets(all: Records) {
  const live: Ticket[] = [];
  for (const name of await readdir(queue())) {
    if (!/^\d{15}-.*\.json$/.test(name)) continue;
    const ticket = await json<Ticket>(join(queue(), name));
    if (!ticket) continue;
    const entry = all.get(ticket.sessionId);
    if (
      entry?.record.session.status === "queued" &&
      !(await deriveOrphan(entry.record))
    )
      live.push(ticket);
  }
  return live.sort((a, b) => a.seq - b.seq);
}
// The caller holds local.lock until the counter is published. A parent can
// reserve a contiguous range before starting its workers in parallel.
async function advanceSequence(count: number) {
  const first = ((await json<number>(`${queue()}.seq`)) ?? 0) + 1;
  const last = first + positive(count, "Ticket count") - 1;
  if (!Number.isSafeInteger(last) || last >= 1e15)
    throw new Error("Queue sequence exhausted.");
  await publishJson(`${queue()}.seq`, last);
  return first;
}
export async function reserveQueueSequences(count: number) {
  const first = await withFileLock(`${queue()}.lock`, () =>
    advanceSequence(count),
  );
  if (first === undefined) throw new Error("Could not reserve queue tickets.");
  return first;
}
type Limits = NonNullable<Awaited<ReturnType<typeof sessionLimits>>>;
type Admission = { limits: Limits; all: Records; legacy: SessionRecord[] };
type Applicant = {
  id: string;
  seq: number;
  limits: Limits;
  slot: Slot;
  held: string[];
};

// Older runners and sessions started before configuration have no slot.
async function legacySessions(all: Records) {
  const occupied = new Set(
    Array.from((await slots()).values(), (s) => s.sessionId),
  );
  const legacy: SessionRecord[] = [];
  for (const { record } of all.values()) {
    if (record.session.status !== "running" || occupied.has(record.session.id))
      continue;
    if (
      (record.owner?.lease || (await ownerState(record.owner)) === "alive") &&
      !(await deriveOrphan(record))
    )
      legacy.push(record.session);
  }
  return legacy;
}
async function freeSlot(path: string, all: Records) {
  return (
    !(await json<Slot>(path)) ||
    !!(await withFileLock(`${path}.lock`, () => reclaim(path, all)))
  );
}
// Returns true without a limit, the first free slot path, or false when full.
async function capacity({ limits, all, legacy }: Admission, key?: string) {
  const max = key === undefined ? limits.global : limits.targets.get(key);
  if (max === undefined) return true;
  const count =
    key === undefined
      ? legacy.length
      : legacy.filter((s) => s.target === key || s.targetId === key).length;
  if (count >= max) return false;
  const dir = join(pool(), key === undefined ? "global" : `target-${key}`);
  let first: string | undefined;
  let free = 0;
  for (let i = 0; i < max; i++) {
    const path = join(dir, String(i));
    if (!(await freeSlot(path, all))) continue;
    first ??= path;
    free++;
    if (free > count) return first;
  }
  return false;
}
async function earlierTicketFits(admission: Admission, seq: number) {
  for (const t of await tickets(admission.all)) {
    if (t.seq >= seq) break;
    if (await capacity(admission, t.target)) return true;
  }
  return false;
}
async function claimSlot(
  path: string,
  recordPath: string,
  { id, slot }: Applicant,
  signal: AbortSignal,
) {
  const acquired = await withFileLock(`${path}.lock`, () =>
    withSessionLock(
      id,
      async () => {
        const current = await json<StoredSession>(recordPath);
        if (current?.session.id !== id || current.session.status !== "queued")
          return false;
        signal.throwIfAborted();
        await publishJson(path, slot, link);
        return true;
      },
      undefined,
      undefined,
      true,
    ),
  );
  if (!acquired) throw new Error("Session fenced before slot acquisition.");
}
async function admit(applicant: Applicant, signal: AbortSignal) {
  signal.throwIfAborted();
  const { id, seq, limits, held } = applicant;
  const all = await records();
  const self = all.get(id);
  if (self?.record.session.status !== "queued")
    throw new Error("Session fenced before slot acquisition.");
  const admission = { limits, all, legacy: await legacySessions(all) };
  if (await earlierTicketFits(admission, seq)) return false;
  // Admission is serialized. Check both pools before publishing either
  // claim so waiters do not wake each other when global capacity is full.
  const target = await capacity(admission, limits.key);
  if (!target) return false;
  const global = await capacity(admission);
  if (!global) return false;
  for (const path of [target, global] as const) {
    if (path === true) continue;
    await claimSlot(path, self.path, applicant, signal);
    held.push(path);
  }
  return true;
}
// Wake on a slot change, after at most one second, at the deadline or on abort.
function poolChange(signal: AbortSignal, deadline: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      watcher?.close();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(
      done,
      Math.min(1000, Math.max(0, deadline - Date.now())),
    );
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(pool(), { recursive: true }, (_event, name) => {
        if (!name || /(?:^|[\\/])\d+$/.test(name)) done();
      });
      watcher.on("error", done);
    } catch {
      /* Poll on unsupported file systems. */
    }
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}
// A worker proved dead before start can leave its ticket without holding a slot.
export async function removeUnstartedTickets(id: string) {
  await mkdir(queue(), { recursive: true, mode: 0o700 });
  await withFileLock(`${queue()}.lock`, async () => {
    for (const name of await readdir(queue())) {
      if (name.endsWith(`-${id}.json`))
        await rm(join(queue(), name), { force: true });
    }
  });
}

export async function enterQueue(
  id: string,
  owner: Slot["owner"],
  limits: Limits,
  reservedSeq?: number,
) {
  const lock = `${queue()}.lock`;
  await mkdir(queue(), { recursive: true, mode: 0o700 });
  await mkdir(pool(), { recursive: true, mode: 0o700 });
  const registration = await withFileLock(lock, async () => {
    const seq = reservedSeq ?? (await advanceSequence(1));
    const path = join(queue(), `${String(seq).padStart(15, "0")}-${id}.json`);
    await publishJson(path, { sessionId: id, target: limits.key, seq });
    return {
      path,
      seq,
      position: (await tickets(await records())).filter((t) => t.seq <= seq)
        .length,
    };
  });
  if (!registration) throw new Error("Could not register session ticket.");
  const { seq } = registration;
  const held: string[] = [];
  const slot: Slot = { sessionId: id, owner, adapter: null };
  const applicant: Applicant = { id, seq, limits, slot, held };
  async function releaseHeld() {
    for (const path of held.splice(0)) await release(path, id);
  }
  async function attempt(signal: AbortSignal) {
    return withFileLock(
      join(pool(), "admission.lock"),
      () => admit(applicant, signal),
      100,
    );
  }
  return {
    position: {
      pool: "local",
      position: registration.position,
    } satisfies QueuePosition,
    async mark(adapter: Slot["adapter"]) {
      for (const path of held) await publishJson(path, { ...slot, adapter });
    },
    async wait(signal: AbortSignal, notice?: () => void) {
      const deadline = Date.now() + (limits.timeout ?? Infinity);
      let waiting = false;
      const checkDeadline = () => {
        if (waiting && Date.now() >= deadline)
          throw new QueueTimeout(`Queue timeout after ${limits.timeout} ms.`);
      };
      for (;;) {
        signal.throwIfAborted();
        checkDeadline();
        if (await attempt(signal)) {
          checkDeadline();
          break;
        }
        if (!waiting) notice?.();
        waiting = true;
        await poolChange(signal, deadline);
      }
      await rm(registration.path, { force: true });
    },
    async close() {
      try {
        await releaseHeld();
      } finally {
        await rm(registration.path, { force: true });
      }
    },
  };
}
