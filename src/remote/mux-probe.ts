// Opens bounded, generation-admitted shell operations with operation-specific frames.
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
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
[ "$frame" = "$2" ] || exit 1
exec 3<&0
(while IFS= read -r ignored; do :; done; kill -TERM 0) <&3 &
watcher=$!
/bin/sh -c "$1" </dev/null 3<&-
status=$?
kill "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
exit "$status"
`;

function shellOperation(name: string, command: string, input: string) {
  return [
    "setsid",
    "-w",
    "/bin/sh",
    "-c",
    supervisor,
    name,
    command,
    JSON.stringify(input),
  ]
    .map(quote)
    .join(" ");
}

export function muxProbeCommand(command: string) {
  return shellOperation("taube-probe", command, "");
}

export function admittedProbe(
  request: AdmissionRequest,
  command: string,
  config: HostConfig,
): Promise<Probe> {
  const socket = admittedSocket(config, request);
  return shellReply(
    request,
    openMux(request, socket, muxProbeCommand(command)),
  );
}

// A setup channel requires its own admission and opening frame. The probe's
// empty frame cannot start a mutation, even when it uses the same generation.
export async function admittedSetup(
  request: AdmissionRequest,
  command: string,
  config: HostConfig,
): Promise<Probe> {
  const socket = admittedSocket(config, request);
  const input = `taube-setup-v1:${randomUUID()}`;
  const run = openMux(
    request,
    socket,
    shellOperation("taube-setup-v1", command, input),
    Readable.from([input]),
  );
  const reply = await shellReply(request, run).catch((error: unknown) => {
    if (
      error instanceof SshProbeError &&
      ["timeout", "invalid_host_info"].includes(error.errorCode)
    )
      throw new SshProbeError(
        "ssh_operation_uncertain",
        "ssh_operation_uncertain",
      );
    throw error;
  });
  if (reply.timedOut || reply.overflow || run.interrupted())
    throw new SshProbeError(
      "ssh_operation_uncertain",
      "ssh_operation_uncertain",
    );
  return reply;
}

async function shellReply(
  request: AdmissionRequest,
  run: ReturnType<typeof openMux>,
): Promise<Probe> {
  const { child, done, cancel, interrupted } = run;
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
