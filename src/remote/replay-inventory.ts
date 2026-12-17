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
import { registrationStatus } from "../dispatch/request-receipt.ts";

export type ReplayLookup = Parameters<typeof registrationStatus>[0] & {
  binding: string;
};

export async function replayInfo(provision: boolean): Promise<{
  features: string[];
  receiverHomeId?: string;
  receiverHomeError?: string;
  receiverHomeReason?: ReceiverHomeReason;
  canInitializeReplay?: boolean;
}> {
  try {
    const id = await receiverHomeId(provision);
    return id
      ? {
          features: [replayCapability, routeFenceCapability],
          receiverHomeId: id,
        }
      : { features: [], canInitializeReplay: true };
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
