// One line of guidance per host failure, shared by the host listing, the
// remote preflight and replay routing.
import type { HostErrorCode } from "../ssh.ts";
import { channelRefusalFix } from "./ssh-errors.ts";

export function hostDiagnostic(h: {
  name: string;
  errorCode: HostErrorCode | null;
  error: string | null;
  status: unknown;
}) {
  switch (h.errorCode) {
    case "ssh_channel_refused":
      return `ssh_channel_refused. ${channelRefusalFix.message}`;
    case "connection_lost":
      return "connection_lost: The shared SSH connection ended or was replaced. Check the connection before dispatching again.";
    case "host_key_changed":
      return "host_key_changed: verify the host fingerprint independently";
    case "host_key_verification_failed":
      return "host_key_verification_failed: check the SSH host key configuration";
    case "taube_missing":
      return `Taube was not found on ${h.name}. Install a compatible Taube CLI on the host or configure hosts.${h.name}.command.`;
    case "incompatible_protocol":
      return `incompatible_protocol: Use a compatible Taube receiver on ${h.name}.`;
    case "invalid_host_info":
      return "invalid_host_info: Check the receiver's host-info output for malformed data or shell startup banners.";
    case "preflight_failed":
      return `preflight_failed: Check the local Taube configuration and host inspection error (${h.error}).`;
    case "max_sessions_mismatch":
      return `max_sessions_mismatch: maxSessions mismatch for ${h.name}. Check the caller and receiver limits.`;
    case "remote_command_failed":
      return `remote_command_failed: check hosts.${h.name}.command (${h.error})`;
    default:
      if (!h.errorCode) return h.error ?? JSON.stringify(h.status);
      if (h.error === h.errorCode || h.error?.startsWith(`${h.errorCode}: `))
        return h.error;
      return `${h.errorCode}: ${h.error?.replace(/^unreachable: /, "") ?? "Host check failed."}`;
  }
}
