// Routes a probe through the published admission contract or ordinary SSH.
import type { HostConfig } from "../dispatch-defaults.ts";
import {
  type AdmissionRequest,
  admissionFailure,
  muxQualification,
} from "./admission.ts";
import { configIdentity } from "./control.ts";
import { admittedProbe } from "./mux-probe.ts";
import { SshProbeError } from "./ssh-errors.ts";
import { type Probe, probeEnvironment } from "./ssh-probe.ts";

// A successful reply must come from the requested master's admitted channel.
export type AdmitProbe = (
  request: AdmissionRequest,
  command: string,
  config: HostConfig,
) => Promise<Probe | ReturnType<typeof admissionFailure>>;

export type ProbeRoute = {
  host: string;
  config: HostConfig;
  deadline: number;
  generation: string | null;
  signal?: AbortSignal;
};
export function admissionError(host: string, supported: boolean) {
  const { errorCode } = admissionFailure(host, supported);
  return new SshProbeError(
    errorCode,
    supported ? "connection_lost" : "admission_unsupported",
  );
}

export function probeRouter(
  admit?: AdmitProbe,
  enabled: boolean | (() => boolean) = !!admit,
) {
  const available = typeof enabled === "function" ? enabled : () => enabled;
  return async (route: ProbeRoute, command: string): Promise<Probe> => {
    const { host, config, deadline, generation, signal } = route;
    if (Date.now() >= deadline)
      throw new SshProbeError("probe timeout", "timeout");
    if (generation === null) return probeEnvironment(config, command, deadline);
    if (!admit || !available()) throw admissionError(host, false);
    const reply = await admit(
      {
        host,
        destination: config.ssh,
        configIdentity: configIdentity(config),
        generation,
        deadline,
        ...(signal ? { signal } : {}),
      },
      command,
      config,
    );
    if ("errorCode" in reply)
      throw admissionError(host, reply.errorCode === "connection_lost");
    if (reply.code === 255 && !reply.timedOut) throw admissionError(host, true);
    return reply;
  };
}

export const productionProbe = probeRouter(admittedProbe, muxQualification);
