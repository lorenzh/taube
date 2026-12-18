// Replay capability and registration state as the receiver reports them in
// host-info. Kept apart from the host inventory so that host-status.ts stays
// about reachability, slots and adapters.
import {
  type ReceiverHomeReason,
  receiverHomeId,
  receiverHomeReason,
  replayCapability,
  routeFenceCapability,
  verifyReceiverHome,
} from "../config/receiver-home.ts";
import {
  type RequestScope,
  registrationStatus,
} from "../dispatch/request-receipt.ts";

export type ReplayLookup = Parameters<typeof registrationStatus>[0] & {
  binding: string;
};

// `bootstrap` is the authorized dispatch scope of a fresh replay registration.
// Only that scope may provision a missing receiver-home identity; an absent
// scope keeps the probe read-only.
export async function replayInfo(bootstrap?: RequestScope): Promise<{
  features: string[];
  receiverHomeId?: string;
  receiverHomeError?: string;
  receiverHomeReason?: ReceiverHomeReason;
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
  } catch (error) {
    return {
      features: [],
      receiverHomeError: "receiver_home_unverified",
      receiverHomeReason: receiverHomeReason(error),
    };
  }
}

export async function lookupReplay(lookup?: ReplayLookup) {
  if (!lookup) return {};
  try {
    await verifyReceiverHome(lookup.binding);
    return { replayState: await registrationStatus(lookup) };
  } catch {
    // An unverified receiver home cannot answer for a registration.
    return { replayState: "unverified" as const };
  }
}
