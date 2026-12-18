// Authorizes receiver identity bootstrap: only an explicitly forwarded
// dispatch scope may provision a missing identity. Every other probe path
// passes no scope and therefore stays non-provisioning.
import { resolveCaller } from "../caller.ts";
import type { RequestScope } from "../dispatch/request-receipt.ts";

export function replayBootstrap(
  env: NodeJS.ProcessEnv,
): RequestScope | undefined {
  const raw = env.TAUBE_REPLAY_BOOTSTRAP;
  if (!raw) return;
  const { flags, dispatcher, requestId } = JSON.parse(raw);
  if (
    typeof dispatcher !== "string" ||
    !dispatcher.trim() ||
    typeof requestId !== "string" ||
    !requestId.trim()
  )
    throw new Error("Missing authorized dispatch scope.");
  return { caller: resolveCaller(env, flags), dispatcher, requestId };
}
