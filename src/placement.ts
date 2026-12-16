import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { receiverHomeError, replayCapability } from "./config/receiver-home.ts";
import type { HostConfig } from "./dispatch-defaults.ts";
import { DispatchError } from "./dispatch-error.ts";
import { taubeHome } from "./home.ts";
import { describe } from "./host-status.ts";
import { withFileLock } from "./session-lease.ts";
import { publishJson } from "./sessions.ts";
import { defaultsTarget } from "./targets.ts";

type Reservation = {
  id: string;
  host: string;
  pool: string;
  pid: number;
  detached: boolean;
};
async function reservations(path: string): Promise<Reservation[]> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}
function alive(r: Reservation) {
  if (r.detached) return true;
  try {
    process.kill(r.pid, 0);
    return true;
  } catch {
    return false;
  }
}
type Host = Awaited<ReturnType<typeof describe>>;
export function mismatch(host: Host, config?: HostConfig) {
  const limit = host.status?.slots.limit;
  return (
    config?.maxSessions != null && limit != null && limit !== config.maxSessions
  );
}
function candidate(
  host: Host,
  target: string,
  adapter: string,
  held: Reservation[],
  config?: HostConfig,
) {
  const s = host.status;
  if (!host.compatible || !s || mismatch(host, config)) return;
  const pool = s.targetPools[target];
  if (
    !pool ||
    !s.adapters.some(
      (a) =>
        [target, adapter].includes(a.id) &&
        a.launcherSource !== undefined &&
        a.available &&
        a.authenticated === true,
    )
  )
    return;
  const targetSlot = s.targetSlots[pool];
  if (!targetSlot) return;
  const global = Math.min(
    s.slots.free ?? Infinity,
    config?.maxSessions == null ? Infinity : config.maxSessions - s.slots.used,
  );
  const free = Math.min(
    global - held.length,
    (targetSlot.free ?? Infinity) - held.filter((r) => r.pool === pool).length,
  );
  if (free > 0)
    return { name: host.name, pool, free, memory: s.freeMemoryBytes };
}
function supportsReplay(host: Host) {
  return (
    !host.receiverHomeError &&
    (host.canInitializeReplay ||
      (Array.isArray(host.features) &&
        host.features.includes(replayCapability)))
  );
}

type Request = {
  hosts: Record<string, HostConfig>;
  target: string;
  labels: string[];
  wait: number;
  replay?: boolean;
  selected?: string;
};
async function select(req: Request, adapter: string, path: string) {
  let held = (await reservations(path)).filter(alive);
  const entries = Object.entries(req.hosts).filter(([, h]) =>
    req.labels.every((l) => h.labels?.includes(l)),
  );
  const names = [
    ...(!req.labels.length ? ["local"] : []),
    ...entries.map(([n]) => n),
  ];
  const hosts = await Promise.all(
    names
      .filter((name) => req.selected === undefined || name === req.selected)
      .map((n) =>
        describe(
          n,
          req.hosts[n],
          held.filter((r) => r.host === n).map((r) => r.id),
        ),
      ),
  );
  const observed = new Set(
    hosts.flatMap((h) => ("registered" in h ? (h.registered ?? []) : [])),
  );
  const missing = new Set(
    hosts.flatMap((h) => ("missing" in h ? (h.missing ?? []) : [])),
  );
  held = held.filter(
    (r) => !observed.has(r.id) && !(r.detached && missing.has(r.id)),
  );
  const compatible = hosts.filter((h) => !req.replay || supportsReplay(h));
  if (
    req.replay &&
    !compatible.length &&
    hosts.some((h) => h.receiverHomeError)
  )
    throw receiverHomeError();
  if (
    req.replay &&
    !compatible.length &&
    hosts.length &&
    hosts.every((h) => h.reachable && h.compatible && !h.receiverHomeError)
  )
    throw new DispatchError("No receiver supports request replay.", {
      code: "host_too_old",
    });
  const choices = compatible.flatMap(
    (h) =>
      candidate(
        h,
        req.target,
        adapter,
        held.filter((r) => r.host === h.name),
        req.hosts[h.name],
      ) ?? [],
  );
  choices.sort(
    (a, b) =>
      b.free - a.free || b.memory - a.memory || a.name.localeCompare(b.name),
  );
  const best = choices[0];
  if (!best) {
    const diagnostics = hosts.flatMap((host) =>
      host.errorCode
        ? [
            `${host.name}: ${host.errorCode}${host.fix ? `. ${host.fix.message}` : ""}`,
          ]
        : [],
    );
    return { diagnostics };
  }
  const reservation = {
    id: randomUUID(),
    host: best.name,
    pool: best.pool,
    pid: process.pid,
    detached: false,
  };
  await publishJson(path, [...held, reservation]);
  return { reservation };
}
export async function dropReservation(id: string, host: string) {
  const path = join(taubeHome(), "placement.json");
  await withFileLock(`${path}.lock`, async () => {
    const rows = await reservations(path);
    const remaining = rows.filter((row) => row.id !== id || row.host !== host);
    if (remaining.length !== rows.length) await publishJson(path, remaining);
  });
}

export async function place(req: Request) {
  const path = join(taubeHome(), "placement.json");
  const adapter = (await defaultsTarget(req.target)).id;
  const deadline = Date.now() + req.wait;
  for (;;) {
    const selection = await withFileLock(`${path}.lock`, () =>
      select(req, adapter, path),
    );
    const r = selection?.reservation;
    if (r)
      return {
        ...r,
        async finish(detached: boolean) {
          await withFileLock(`${path}.lock`, async () => {
            const rows = await reservations(path);
            await publishJson(
              path,
              rows.flatMap((row) =>
                row.id !== r.id
                  ? [row]
                  : detached
                    ? [{ ...row, detached }]
                    : [],
              ),
            );
          });
        },
      };
    if (Date.now() >= deadline) {
      throw new Error(
        [
          "No eligible host has free global and target slots.",
          ...(selection?.diagnostics ?? []),
        ].join(" "),
      );
    }
    await delay(Math.min(200, deadline - Date.now()));
  }
}
