import { randomUUID } from "node:crypto";
import { DispatchError, gitMissingDiagnostic } from "../dispatch-error.ts";
import { planRemoteWorktree } from "../worktree.ts";
import {
  redactRepositoryUrl,
  repositoryGit,
  validateRepositoryUrl,
} from "../worktrees/repository-git.ts";
import {
  finishClaim,
  repositoryId,
  verifyClaim,
} from "../worktrees/repository-owner.ts";
import { committerIdentity } from "../worktrees/repository-preflight.ts";
import { parseCommandArgs } from "./parse-args.ts";
import { relayRepository } from "./repository-relay.ts";

function print(report: Record<string, unknown>, json: boolean) {
  if (json) console.log(JSON.stringify(report));
  else if (report.errorCode)
    console.error(
      `${report.host}: ${report.errorCode} ${report.error ?? ""}`.trim(),
    );
  else
    console.log(
      `${report.host}: ${report.baseOid} fetch ${report.fetch}, push ${report.pushCheck}, identity ${report.identity}`,
    );
}
async function local(url: string, ref: string) {
  const id = randomUUID();
  const result = {
    host: "local",
    repository: { id: repositoryId(url), url: redactRepositoryUrl(url) },
    baseOid: null as string | null,
    fetch: "failed",
    pushCheck: "not_run",
    identity: "unknown",
    fix: null,
  };
  try {
    const plan = await planRemoteWorktree(url, ref, id, {
      check: async (claim, oid) => {
        result.baseOid = oid;
        result.fetch = "ok";
        result.identity = await committerIdentity(claim);
        result.pushCheck = "failed";
      },
    });
    try {
      await verifyClaim(plan.claim);
      await repositoryGit(plan.common, [
        "update-ref",
        "-d",
        `refs/taube/base/${id}`,
        plan.tree.base,
      ]);
    } finally {
      await finishClaim(plan.claim);
    }
    return { ...result, pushCheck: "dry_run_passed", errorCode: null };
  } catch (error) {
    if (!(error instanceof DispatchError)) throw error;
    const errorCode = error.failure.code;
    if (errorCode === "git_missing")
      return { ...result, errorCode, ...gitMissingDiagnostic() };
    return { ...result, errorCode, error: error.message };
  }
}
function remote(host: string, url: string, ref: string, json: boolean) {
  return relayRepository(host, {
    capability: "repositoryCheck",
    argv: ["check", url, "--ref", ref],
    invalid: "Invalid repository check response.",
    print: (report) => print(report, json),
    unsupported: (info) => ({ fix: info.fix }),
    decorate: (value) =>
      value.errorCode === "git_missing" ? gitMissingDiagnostic(host) : {},
  });
}

export async function checkRepository(args: string[]) {
  const { values, positionals } = parseCommandArgs({
    args,
    allowPositionals: true,
    options: {
      host: { type: "string", default: "local" },
      ref: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const { host, json, ref } = values;
  if (!ref || positionals.length !== 1 || host === "auto")
    throw new Error(
      "Usage: taube repositories check URL --ref REF [--host NAME] [--json]",
    );
  try {
    const url = validateRepositoryUrl(positionals[0]);
    if (host !== "local") return await remote(host, url, ref, json);
    const report = await local(url, ref);
    print(report, json);
    return report.errorCode ? 1 : 0;
  } catch (error) {
    if (!(error instanceof DispatchError)) throw error;
    print({ host, errorCode: error.failure.code, error: error.message }, json);
    return 1;
  }
}
