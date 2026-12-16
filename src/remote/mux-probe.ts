// Sends bounded shell probes through the same admitted channel as session relays.
import type { HostConfig } from "../dispatch-defaults.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type AdmissionRequest,
  isManagedDestination,
  muxQualification,
  usesManagedAdmission,
} from "./admission.ts";
import { configIdentity, controlSocket, inspectConnection } from "./control.ts";
import { openMux } from "./mux.ts";
import { SshProbeError } from "./ssh-errors.ts";
import { boundedText, type Probe, quote } from "./ssh-probe.ts";

// A managed target never falls back to an ordinary login after a missing or
// failed observation. Observation selects the generation; the driver admits it.
export async function currentSessionGeneration(config: HostConfig) {
  if (!usesManagedAdmission(config.ssh)) return null;
  if (!muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  const connection = await inspectConnection(config);
  if (
    connection.connectionErrorCode ||
    connection.connection !== "open" ||
    !connection.masterGeneration
  )
    throw new SshProbeError("connection_lost", "connection_lost");
  return connection.masterGeneration;
}

export function admittedSocket(config: HostConfig, request: AdmissionRequest) {
  if (!muxQualification())
    throw new SshProbeError("admission_unsupported", "admission_unsupported");
  const socket = controlSocket(config);
  if (
    !socket ||
    !isManagedDestination(config.ssh) ||
    request.signal?.aborted ||
    config.ssh !== request.destination ||
    configIdentity(config) !== request.configIdentity
  )
    throw new SshProbeError("connection_lost", "connection_lost");
  return socket;
}

// Discovery precedes knowledge of the receiver's Node and Taube paths. Use
// the driver's empty opening frame and EOF protocol in its own process group.
const supervisor = `
IFS= read -r frame || exit 143
[ "$frame" = '""' ] || exit 1
exec 3<&0
(while IFS= read -r ignored; do :; done; kill -TERM 0) <&3 &
watcher=$!
/bin/sh -c "$1" </dev/null 3<&-
status=$?
kill "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
exit "$status"
`;

export function muxProbeCommand(command: string) {
  return ["setsid", "-w", "/bin/sh", "-c", supervisor, "taube-probe", command]
    .map(quote)
    .join(" ");
}

export async function admittedProbe(
  request: AdmissionRequest,
  command: string,
  config: HostConfig,
): Promise<Probe> {
  const socket = admittedSocket(config, request);
  const { child, done, cancel, interrupted } = openMux(
    request,
    socket,
    muxProbeCommand(command),
  );
  const { stdout: output, stderr: diagnostic } = child;
  if (!output || !diagnostic) {
    cancel();
    await done;
    throw new SshProbeError("Missing probe pipes", "connection_lost");
  }
  let overflow = false;
  const limit = () => {
    overflow = true;
    cancel();
  };
  try {
    const [stdout, stderr, code] = await Promise.all([
      boundedText(output, 256 * 1024, limit),
      boundedText(diagnostic, 64 * 1024, limit),
      done,
    ]);
    return {
      stdout,
      stderr,
      code,
      overflow,
      timedOut: interrupted() && Date.now() >= request.deadline,
    };
  } catch (error) {
    if (overflow)
      throw new SshProbeError(
        "Probe output exceeded its limit",
        "invalid_host_info",
      );
    if (interrupted() && Date.now() >= request.deadline)
      throw new SshProbeError("probe timeout", "timeout");
    const message = errorMessage(error);
    for (const code of [
      "ssh_channel_refused",
      "mux_request_refused",
      "ssh_operation_uncertain",
    ] as const) {
      if (message.startsWith(code)) throw new SshProbeError(message, code);
    }
    throw new SshProbeError("connection_lost", "connection_lost");
  }
}
