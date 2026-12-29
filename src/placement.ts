import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { receiverHomeError, replayCapability } from "./config/receiver-home.ts";
import type { HostConfig } from "./dispatch-defaults.ts";
import { DispatchError } from "./dispatch-error.ts";
import { taubeHome } from "./home.ts";
import { describe } from "./host-status.ts";
import { NoEligibleHost, type Rejection } from "./remote/placement-policy.ts";
import { withFileLock } from "./session-lease.ts";
import { publishJson } from "./sessions.ts";
import { defaultsTarget } from "./targets.ts";

// Include lock contention in the lifetime of a three-second probe.
const maxObservationAge = 5000;
type Reservation = {
  id: string;
  host: string;
  pool: string;
  pid: number;
  detached: boolean;
  registeredAt?: number;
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
function rejection(name: string, reason: string, message: string): Rejection {
  return { name, reason, fix: { message, command: null } };
}

function adapterProblem(
  name: string,
  s: NonNullable<Host["status"]>,
  target: string,
  adapter: string,
): Rejection | undefined {
  const pool = s.targetPools[target];
  const matches = s.adapters.filter((a) => [target, adapter].includes(a.id));
  const usable = matches.filter(
    (a) => a.launcherSource !== undefined && a.available,
  );
  if (!pool || !usable.length)
    return {
      name,
      reason: "adapter_missing",
      fix: matches[0]?.fix ?? {
        message: "Check the adapter installation on this host.",
        command: null,
      },
    };
  if (
    !usable.some(
      (a) =>
        a.authenticated === true &&
        a.checkStatus === "ok" &&
        (a.authState === "authenticated" || a.authState === "not_required"),
    )
  )
    return rejection(
      name,
      usable.some((a) => a.authenticated === null)
        ? "adapter_auth_unknown"
        : "adapter_unauthenticated",
      "Check the adapter login on this host.",
    );
}
function candidate(
  host: Host,
  req: Request,
  adapter: string,
  held: Reservation[],
) {
  const { name, status: s } = host;
  const { target } = req;
  const config = req.hosts[name];
  if (!s || host.errorCode) {
    const reason = host.errorCode ?? "invalid_host_info";
    const fallback = reason.startsWith("host_key_")
      ? "Verify the SSH host key independently."
      : "Check the receiver and its configuration.";
    return {
      name,
      reason,
      fix: host.fix ?? { message: fallback, command: null },
    };
  }
  if (req.replay && !supportsReplay(host))
    return rejection(
      name,
      "host_too_old",
      "Use a receiver with request replay.",
    );
  const pool = s.targetPools[target];
  const problem = adapterProblem(name, s, target, adapter);
  if (problem) return problem;
  const targetSlot = s.targetSlots[pool];
  if (!targetSlot)
    return rejection(name, "no_free_slot", "Check the target slot limit.");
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
  return rejection(
    name,
    "no_free_slot",
    "Wait for capacity or increase --host-wait-ms.",
  );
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
  excluded?: Rejection[];
};
function definitive(host: Host) {
  return (
    host.errorCode === "auth_required" ||
    host.errorCode === "taube_missing" ||
    host.errorCode?.startsWith("host_key_")
  );
}

// Probe without the lock. Only IDs in the observed host's tracking set
// can be retired when the lock is reacquired.
async function probe(
  req: Request,
  path: string,
  deadline: number,
  failed: Map<string, Host>,
) {
  const names = [
    ...(!req.labels.length ? ["local"] : []),
    ...Object.keys(req.hosts),
  ];
  return Promise.all(
    names
      .filter((n) => req.selected === undefined || n === req.selected)
      .map(async (n) => {
        const cached = failed.get(n);
        if (cached) return cached;
        const until = Math.min(Date.now() + 3000, deadline);
        const inspect = async () => {
          const prior = (await reservations(path)).filter((r) => r.host === n);
          const ids = prior.map((r) => r.id);
          const h = await describe(n, req.hosts[n], ids, { deadline: until });
          if ("registered" in h) {
            h.registered = h.registered?.filter((id) => ids.includes(id));
            h.missing = h.missing?.filter((id) =>
              prior.some((r) => r.detached && r.id === id),
            );
          }
          return h;
        };
        let h = await inspect();
        // Another caller can publish the first launch plan while we try
        // to acquire its check token. Give that check time to finish.
        while (
          (h.errorCode === "check_in_progress" ||
            h.errorCode === "check_superseded") &&
          Date.now() + 1000 < until
        ) {
          await delay(1000);
          h = await inspect();
        }
        if (definitive(h)) failed.set(n, h);
        return h;
      }),
  );
}

// A slower overlapping probe still needs to subtract sessions it did not
// observe. Keep registration evidence until all older probes have expired.
async function reconcile(path: string, hosts: Host[], now: number) {
  const rows = (await reservations(path)).filter(alive);
  const held: Reservation[] = [];
  const retained = rows.filter((r) => {
    const h = hosts.find((h) => h.name === r.host);
    if (h && "registered" in h) {
      if (h.missing?.includes(r.id) && r.detached) return false;
      if (h.registered?.includes(r.id)) r.registeredAt ??= now;
      else held.push(r);
    }
    return !r.registeredAt || now - r.registeredAt <= maxObservationAge;
  });
  return { held, retained };
}

async function select(
  req: Request,
  adapter: string,
  path: string,
  hosts: Host[],
  started: number,
) {
  const now = Date.now();
  if (now - started > maxObservationAge)
    return {
      diagnostics: [
        ...(req.excluded ?? []),
        ...hosts.map((h) => rejection(h.name, "timeout", "Retry placement.")),
      ],
    };
  const { held, retained } = await reconcile(path, hosts, now);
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
  const results = hosts.map((h) =>
    candidate(
      h,
      req,
      adapter,
      held.filter((r) => r.host === h.name),
    ),
  );
  const choices = results.filter((item) => "pool" in item);
  choices.sort(
    (a, b) =>
      b.free - a.free || b.memory - a.memory || a.name.localeCompare(b.name),
  );
  const best = choices[0];
  if (!best) {
    const diagnostics: Rejection[] = [
      ...(req.excluded ?? []),
      ...results.filter((item) => "reason" in item),
    ];
    return { diagnostics };
  }
  const reservation = {
    id: randomUUID(),
    host: best.name,
    pool: best.pool,
    pid: process.pid,
    detached: false,
  };
  await publishJson(path, [...retained, reservation]);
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
  const failed = new Map<string, Host>();
  for (;;) {
    const started = Date.now();
    const hosts = await probe(
      req,
      path,
      req.wait ? deadline : Infinity,
      failed,
    );
    const selection = await withFileLock(`${path}.lock`, () =>
      select(req, adapter, path, hosts, started),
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
    if (Date.now() >= deadline || hosts.every(definitive))
      throw new NoEligibleHost(selection?.diagnostics ?? []);
    await delay(Math.min(1000, deadline - Date.now()));
    if (Date.now() >= deadline)
      throw new NoEligibleHost(selection?.diagnostics ?? []);
  }
}
