// Shared request and failure contract for master-authorized probes and relays.
export const generationBoundSessions = false;
export const generationPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export type AdmissionRequest = {
  host: string;
  destination: string;
  configIdentity: string;
  generation: string;
  deadline: number;
};

export function admissionFailure(host: string, supported: boolean) {
  return supported
    ? {
        errorCode: "connection_lost",
        fix: { argv: ["taube", "hosts", "connect", host], runOn: "local" },
      }
    : { errorCode: "admission_unsupported", fix: null };
}
