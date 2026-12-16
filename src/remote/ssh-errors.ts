export const channelRefusalFix = {
  message:
    "Free a channel, use --detach for dispatches, batch waits, or ask the host administrator to review MaxSessions.",
  command: null,
};

export type ProbeErrorCode =
  | "admission_unsupported"
  | "auth_required"
  | "connection_lost"
  | "host_key_unknown"
  | "host_key_changed"
  | "host_key_verification_failed"
  | "timeout"
  | "unreachable"
  | "taube_missing"
  | "remote_command_failed"
  | "taube_failed"
  | "ssh_channel_refused"
  | "invalid_host_info"
  | "incompatible_protocol"
  | "inspection_unsupported"
  | "node_missing"
  | "node_too_old"
  | "unsupported_remote_platform"
  | "check_superseded"
  | "check_in_progress"
  | "launch_state_failed"
  | "mux_request_refused"
  | "ssh_operation_uncertain";

export type HostErrorCode =
  | ProbeErrorCode
  | "max_sessions_mismatch"
  | "preflight_failed";

export class SshProbeError extends Error {
  readonly errorCode: ProbeErrorCode;
  constructor(message: string, errorCode: ProbeErrorCode) {
    super(message);
    this.errorCode = errorCode;
  }
}
