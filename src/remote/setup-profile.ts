import { DispatchError } from "../dispatch-error.ts";
import { describe } from "../host-status.ts";
import type { SshHostConfig } from "../ssh.ts";
export async function checkSetupHost(
  profile: string | undefined,
  host: string,
  config: SshHostConfig,
) {
  if (!profile) return;
  const info = await describe(host, config);
  if (!("setupProfiles" in info) || !info.setupProfiles)
    throw new DispatchError("Host lacks setup support.", {
      code: "host_too_old",
    });
  if (!info.setupProfiles.includes(profile))
    throw new DispatchError("Unknown setup profile.", {
      code: "setup_profile_unknown",
    });
}
