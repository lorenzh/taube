// Keeps the launch plan and its per-host check ordering private to one Taube home.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type HostConfig, readConfig } from "../dispatch-defaults.ts";
import { taubeHome } from "../home.ts";
import { withFileLock } from "../session-lease.ts";
import { publishJson } from "../sessions.ts";
import { isRecord } from "../shared/record.ts";
import { configIdentity } from "./control.ts";

export type LaunchSource = "configured" | "versioned" | "login-path";
export type LaunchPlan = {
  schemaVersion: 1;
  ssh: string;
  configHash: string;
  checkedAt: string;
  platform: string;
  loginPath: string;
  command: string[];
  source: LaunchSource;
  taubeVersion: string;
  node: string;
};

function planPath(host: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(host))
    throw new Error("Invalid host name");
  return join(taubeHome(), "hosts", `${host}.json`);
}

async function readState(path: string): Promise<unknown> {
  const raw = await readFile(path, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isPlan(value: unknown): value is LaunchPlan {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.ssh === "string" &&
    typeof value.configHash === "string" &&
    typeof value.checkedAt === "string" &&
    typeof value.platform === "string" &&
    typeof value.loginPath === "string" &&
    !value.loginPath.includes("\0") &&
    typeof value.node === "string" &&
    typeof value.taubeVersion === "string" &&
    ["configured", "versioned", "login-path"].some((s) => s === value.source) &&
    Array.isArray(value.command) &&
    value.command[0]?.startsWith?.("/") === true &&
    value.command.every((arg) => typeof arg === "string" && !arg.includes("\0"))
  );
}

function generationOf(
  order: Record<string, unknown> | undefined,
  scope: unknown,
) {
  if (typeof order?.generation === "string") return order.generation;
  if (isRecord(scope) && typeof scope.generation === "string")
    return scope.generation;
  return null;
}

export async function launchState(host: string, config: HostConfig) {
  const path = planPath(host);
  const value = await readState(path);
  const scope =
    value === undefined ? undefined : await readState(`${path}.scope`);
  const order = isRecord(value) ? value : undefined;
  const bound =
    isRecord(scope) &&
    scope.checkedAt === order?.checkedAt &&
    scope.configHash === order?.configHash;
  return {
    seen: value !== undefined,
    readOnly: bound && scope.readOnly === true,
    generation: generationOf(order, scope),
    plan:
      bound &&
      isPlan(value) &&
      value.ssh === config.ssh &&
      value.configHash === configIdentity(config)
        ? value
        : null,
  };
}

async function configMatches(host: string, expected?: HostConfig) {
  if (!expected) return true;
  const current = (await readConfig()).hosts?.[host];
  return !!current && configIdentity(current) === configIdentity(expected);
}

// A pending record invalidates the plan before any remote work. If the process
// dies or publication fails, the same record prevents legacy lookup.
export async function beginCheck(
  host: string,
  opts: {
    deadline: number;
    implicit: boolean;
    generation: string | null;
    config?: HostConfig;
  },
) {
  const path = planPath(host);
  const lock = <T>(work: () => Promise<T>) =>
    withFileLock(`${path}.lock`, work, Math.max(0, opts.deadline - Date.now()));
  const token = randomUUID();
  const began = await lock<
    true | "timeout" | "check_superseded" | "check_in_progress"
  >(async () => {
    if (Date.now() >= opts.deadline) return "timeout";
    if (!(await configMatches(host, opts.config))) return "check_superseded";
    const prior = await readState(path);
    const scope = await readState(`${path}.scope`);
    if (
      opts.implicit &&
      isPlan(prior) &&
      isRecord(scope) &&
      scope.checkedAt === prior.checkedAt &&
      scope.configHash === prior.configHash &&
      opts.config &&
      prior.configHash === configIdentity(opts.config)
    )
      return "check_superseded";
    if (
      opts.implicit &&
      isRecord(prior) &&
      typeof prior.until === "number" &&
      prior.until > Date.now()
    )
      return "check_in_progress";
    const generation = generationOf(isRecord(prior) ? prior : undefined, scope);
    await publishJson(path, {
      schemaVersion: 1,
      token,
      until: opts.deadline,
      generation,
    });
    return true;
  });
  if (began !== true) return began ?? "timeout";
  return async (
    verify: () => Promise<{ plan: LaunchPlan; readOnly: boolean } | string>,
  ) =>
    lock(async () => {
      const current = await readState(path);
      if (!isRecord(current) || current.token !== token)
        return "check_superseded";
      const outcome = await verify();
      if (typeof outcome === "string") {
        await publishJson(path, {
          schemaVersion: 1,
          invalid: true,
          generation: current.generation,
        });
        return outcome;
      }
      // Publish the binding first. A crash here still leaves the plan pending.
      await publishJson(`${path}.scope`, {
        generation: opts.generation,
        readOnly: outcome.readOnly,
        checkedAt: outcome.plan.checkedAt,
        configHash: outcome.plan.configHash,
      });
      await publishJson(path, outcome.plan);
      return null;
    });
}

export async function invalidatePlan(
  host: string,
  plan: LaunchPlan,
  deadline: number,
) {
  const path = planPath(host);
  return withFileLock(
    `${path}.lock`,
    async () => {
      const current = await readState(path);
      if (JSON.stringify(current) !== JSON.stringify(plan)) return;
      const generation = generationOf(
        undefined,
        await readState(`${path}.scope`),
      );
      await publishJson(path, { schemaVersion: 1, invalid: true, generation });
      return true;
    },
    Math.max(0, deadline - Date.now()),
  );
}
