// Reads the generation-bound options of a remote command and reports refusals.

import { admissionFailure, generationPattern } from "../remote/admission.ts";
import { SshProbeError } from "../remote/ssh-errors.ts";
import type { RemoteOptions as Parsed } from "./remote-options.ts";

export function reportAdmission(
  host: string,
  p: Parsed,
  supported: boolean,
): never {
  const failure = admissionFailure(host, supported);
  if (p.get("output") === "json") console.log(JSON.stringify(failure));
  throw new SshProbeError(failure.errorCode, failure.errorCode);
}

// A refusal of the approved master must not fall back to ordinary batch SSH.
export function reportNamedSessionError(
  host: string,
  p: Parsed,
  error: unknown,
): never {
  if (error instanceof SshProbeError) {
    if (error.errorCode === "connection_lost") reportAdmission(host, p, true);
    if (error.errorCode === "admission_unsupported")
      reportAdmission(host, p, false);
  }
  throw error;
}

export function admissionDeadline(p: Parsed, startedAt: number) {
  const wait = p.positionals[0] === "wait" ? p.get("timeout-ms") : undefined;
  const budget = wait === undefined ? 300_000 : Number(wait);
  if (!Number.isSafeInteger(budget) || budget <= 0 || budget > 2_147_483_647)
    throw new Error("Invalid admission timeout");
  return startedAt + budget;
}

export async function requestedGeneration(
  command: string,
  p: Parsed,
  name: string,
) {
  if (!p.values.has("connected-only") && !p.values.has("master-generation"))
    return;
  if (!["sessions", "dispatch"].includes(command))
    throw new Error(
      "Generation-bound options require sessions or dispatch --session",
    );
  const generation = p.get("master-generation") ?? "";
  if (
    p.values.get("connected-only")?.length !== 1 ||
    p.values.get("master-generation")?.length !== 1 ||
    !generationPattern.test(generation)
  )
    throw new Error("Use --connected-only with one valid --master-generation");
  if (
    !name ||
    name === "local" ||
    name === "auto" ||
    p.values.get("host")?.length !== 1 ||
    ["repo", "repo-local", "ref", "host-label", "host-wait-ms"].some((flag) =>
      p.values.has(flag),
    )
  )
    throw new Error(
      "Generation-bound sessions require one explicit remote --host NAME",
    );
  if (command === "dispatch") return generation;
  const { isSessionOperation } = await import("../session-cli.ts");
  if (!isSessionOperation(p.positionals[0]))
    throw new Error("Unsupported generation-bound sessions subcommand");
  return generation;
}
