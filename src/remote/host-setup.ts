// Limits setup to explicit callers and keeps consent bound to one proposed argv.
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { managedHostVersion, readConfig } from "../dispatch-defaults.ts";
import { isRecord } from "../shared/record.ts";
import { configIdentity, inspectConnection } from "./control.ts";
import { candidateVerifier, environmentCommand } from "./environment-probe.ts";
import { checkEnvironment, type MissingEnvironment } from "./host-check.ts";
import { inspectionIdentity, inspectionProof } from "./inspection.ts";
import { admittedSetup } from "./mux-probe.ts";
import type { ProbeRoute } from "./probe-route.ts";
import { setupTransaction } from "./setup-transaction.ts";
import { SshProbeError } from "./ssh-errors.ts";
import { probeEnvironment, quote } from "./ssh-probe.ts";

type Check = Awaited<ReturnType<typeof checkEnvironment>>;
type Setup = {
  method: "npm" | null;
  status: "skipped" | "installed" | "already_installed" | "failed";
  errorCode: string | null;
};
type Proposal = ReturnType<typeof propose>;
type Outcome = { setup: Setup; published?: string; recheck?: boolean };
export const skippedSetup: Setup = {
  method: null,
  status: "skipped",
  errorCode: null,
};
const failed = (errorCode: string): Setup => ({
  method: "npm",
  status: "failed",
  errorCode,
});

function propose(home: string) {
  const version = managedHostVersion;
  const base = posix.join(home, ".taube/cli");
  const final = posix.join(base, version);
  const stage = posix.join(base, `.staging-${version}-${randomUUID()}`);
  const argv = [
    "npm",
    "install",
    "--prefix",
    stage,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `@losoft/taube@${version}`,
  ];
  return { base, final, stage, version, argv };
}
async function current(route: ProbeRoute) {
  const config = (await readConfig()).hosts?.[route.host];
  if (!config || configIdentity(config) !== configIdentity(route.config))
    return "check_superseded";
  const observed = await inspectConnection(config);
  if (
    observed.masterGeneration !== route.generation ||
    observed.connectionErrorCode === "connection_check_failed"
  )
    return "connection_lost";
  return null;
}
async function execute(
  route: ProbeRoute,
  env: MissingEnvironment,
  proposal: Proposal,
): Promise<Outcome> {
  const error = await current(route);
  if (error) return { setup: failed(error) };
  const identity = await inspectionIdentity();
  if (!identity) return { setup: failed("install_failed") };
  const input = {
    ...env,
    ...proposal,
    identity,
    proof: inspectionProof,
    verifier: candidateVerifier,
    check: environmentCommand(route.config, true, identity),
  };
  const command =
    `PATH=${quote(env.loginPath)} ` +
    [
      env.nodePath,
      "--no-warnings",
      "-e",
      setupTransaction,
      "--",
      JSON.stringify(input),
    ]
      .map(quote)
      .join(" ");
  try {
    const reply = await deliverSetup(route, command);
    if (reply.code !== 0 || reply.overflow || reply.timedOut)
      return { setup: failed("install_failed") };
    return setupReply(JSON.parse(reply.stdout), proposal);
  } catch (error) {
    // Delivery can be uncertain. Only a fresh explicit attempt may reconcile it.
    if (error instanceof SshProbeError)
      return { setup: failed(error.errorCode) };
  }
  return { setup: failed("install_failed") };
}

function deliverSetup(route: ProbeRoute, command: string) {
  const { host, config, generation, deadline } = route;
  if (generation === null) return probeEnvironment(config, command, deadline);
  return admittedSetup(
    {
      host,
      destination: config.ssh,
      configIdentity: configIdentity(config),
      generation,
      deadline,
    },
    command,
    config,
  );
}

function setupReply(value: unknown, proposal: Proposal): Outcome {
  if (!isRecord(value)) return { setup: failed("install_failed") };
  if (value.status === "environment_changed")
    return { setup: failed("install_failed"), recheck: true };
  if (value.status === "failed")
    return {
      setup: failed(
        typeof value.errorCode === "string" &&
          ["version_unavailable", "staging_collision"].includes(value.errorCode)
          ? value.errorCode
          : "install_failed",
      ),
    };
  const published = posix.join(proposal.final, "node_modules/.bin/taube");
  if (
    (value.status === "installed" && value.published === published) ||
    (value.status === "already_installed" &&
      (value.published === null || value.published === published))
  ) {
    const setup: Setup = {
      method: "npm",
      status: value.status,
      errorCode: null,
    };
    return { setup, published: value.published ?? undefined };
  }
  return { setup: failed("install_failed") };
}

export async function setupHost(
  route: Omit<ProbeRoute, "deadline">,
  initial: Check,
  consent: (proposal: Proposal) => Promise<boolean>,
  retryCollision: boolean,
): Promise<{ check: Check; setup: Setup }> {
  const env = initial.result.missing;
  if (initial.result.errorCode !== "taube_missing" || !env)
    return { check: initial, setup: skippedSetup };
  for (let attempt = 0; attempt < (retryCollision ? 2 : 1); attempt++) {
    const proposal = propose(env.home);
    if (!(await consent(proposal)))
      return { check: initial, setup: skippedSetup };
    const prerequisite = prerequisiteFailure(initial, env);
    if (prerequisite)
      return { check: prerequisite.check, setup: failed(prerequisite.code) };
    const outcome = await execute(
      { ...route, deadline: Date.now() + 135_000 },
      env,
      proposal,
    );
    if (outcome.setup.errorCode === "staging_collision" && retryCollision)
      continue;
    return finishSetup(route, initial, outcome);
  }
  return { check: initial, setup: failed("install_failed") };
}

async function finishSetup(
  route: Omit<ProbeRoute, "deadline">,
  initial: Check,
  { setup, published, recheck }: Outcome,
): Promise<{ check: Check; setup: Setup }> {
  const code = setup.errorCode;
  if (
    code === "connection_lost" ||
    code === "admission_unsupported" ||
    code === "check_superseded"
  )
    return {
      check: {
        connection: await inspectConnection(route.config),
        result: { ...initial.result, errorCode: code },
      },
      setup,
    };
  if (setup.status === "failed" && !recheck)
    return {
      check: initial,
      setup:
        setup.errorCode === "staging_collision"
          ? failed("install_failed")
          : setup,
    };
  const check = await checkEnvironment(route.host, route.config, {
    setupRecheck: { generation: route.generation, published },
  });
  return {
    check,
    setup: check.result.plan
      ? setup
      : failed(
          check.result.errorCode === "connection_lost" ||
            check.result.errorCode === "admission_unsupported"
            ? check.result.errorCode
            : "install_failed",
        ),
  };
}

function prerequisiteFailure(check: Check, env: MissingEnvironment) {
  if (!env.nodePath || !check.result.node)
    return {
      check: {
        ...check,
        result: { ...check.result, errorCode: "node_missing" as const },
      },
      code: "node_missing",
    };
  if (!env.supportedNode) return { check, code: "node_too_old" };
  if (!env.npmPath) return { check, code: "npm_missing" };
}
