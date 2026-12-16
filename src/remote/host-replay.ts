// Verifies replay identity and permits bootstrap only for an authorized fresh registration.
import { resolveCaller } from "../caller.ts";
import {
  receiverHomeId,
  replayCapability,
  routeFenceCapability,
  verifyReceiverHome,
} from "../config/receiver-home.ts";
import {
  type RequestScope,
  registrationStatus,
} from "../dispatch/request-receipt.ts";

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

export async function replayInfo(bootstrap?: RequestScope): Promise<{
  features: string[];
  receiverHomeId?: string;
  receiverHomeError?: string;
  canInitializeReplay?: boolean;
  replayState?: "classic";
}> {
  try {
    const state = bootstrap && (await registrationStatus(bootstrap));
    if (state === "classic") return { features: [], replayState: "classic" };
    const id = await receiverHomeId(state === "absent");
    return id
      ? {
          features: [
            replayCapability,
            routeFenceCapability,
            "repositories-recover",
          ],
          receiverHomeId: id,
        }
      : { features: ["repositories-recover"], canInitializeReplay: true };
  } catch {
    return { features: [], receiverHomeError: "receiver_home_unverified" };
  }
}

export type ReplayLookup = Parameters<typeof registrationStatus>[0] & {
  binding: string;
};

export async function lookupReplay(lookup?: ReplayLookup) {
  if (!lookup) return {};
  try {
    await verifyReceiverHome(lookup.binding);
    return { replayState: await registrationStatus(lookup) };
  } catch {
    return { replayState: "unverified" as const };
  }
}
