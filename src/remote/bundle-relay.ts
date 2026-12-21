import { relayCallerEnv } from "../caller.ts";
import { DispatchError } from "../dispatch-error.ts";
import { isRecord } from "../shared/record.ts";
import { prepareRelay, type SshHostConfig } from "../ssh.ts";
import { fail, receive } from "../worktrees/bundle.ts";
import type { RepositoryClaim } from "../worktrees/repository-owner.ts";

export type Destination = { host: string; config: SshHostConfig };
export async function exchange(
  dest: Destination,
  op: string,
  input: object,
  file?: string,
) {
  let response: unknown;
  const download = op === "download" && file;
  const run = await prepareRelay(dest.config, {
    host: dest.host,
    env: relayCallerEnv(process.env),
    argv: [
      "_repo-local",
      op,
      Buffer.from(JSON.stringify(input)).toString("base64url"),
    ],
    format: download ? { sink: (stream) => receive(stream, download) } : "json",
    receive: async (value) => {
      response = value;
    },
    file: file && !download ? file : Buffer.alloc(0),
    timeoutMs: 600000,
  });
  if (await run().catch(() => 1)) fail();
  if (download) return {};
  if (!isRecord(response)) fail();
  if (isRecord(response.failure)) {
    const code = response.failure.code;
    if (
      code === "setup_profile_unknown" ||
      code === "setup_tool_missing" ||
      code === "repo_object_format_unsupported" ||
      code === "repo_config_unsafe" ||
      code === "repo_result_unavailable"
    )
      throw new DispatchError(code, { code });
    fail();
  }
  return response;
}
export function claimFrom(reply: Record<string, unknown>) {
  const claim = reply.claim;
  if (
    !isRecord(claim) ||
    claim.kind !== "transfer" ||
    typeof claim.token !== "string"
  )
    fail();
  return claim as RepositoryClaim;
}
export async function release(dest: Destination, claim?: RepositoryClaim) {
  if (claim) await exchange(dest, "release", { claim }).catch(() => undefined);
}
