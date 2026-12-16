// Shared request and failure contract for master-authorized probes and relays.
import { spawnSync } from "node:child_process";

declare const TAUBE_MUX_QUALIFICATION: boolean;

let available: boolean | undefined;
export function muxQualification() {
  if (
    typeof TAUBE_MUX_QUALIFICATION === "undefined" ||
    !TAUBE_MUX_QUALIFICATION ||
    process.platform !== "linux"
  )
    return false;
  available ??= detectCandidateRuntime();
  return available;
}

function detectCandidateRuntime() {
  const options = {
    timeout: 500,
    killSignal: "SIGKILL" as const,
    encoding: "utf8" as const,
  };
  return (
    spawnSync(
      "python3",
      [
        "-I",
        "-B",
        "-c",
        "import fcntl, socket; assert hasattr(socket, 'SO_PEERCRED')",
      ],
      options,
    ).status === 0
  );
}

// Only an explicitly built qualification binary can advertise the candidate.
export function generationBoundSessions() {
  return muxQualification() && qualifiedSshLauncher();
}
export const generationPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export type AdmissionRequest = {
  host: string;
  destination: string;
  configIdentity: string;
  generation: string;
  deadline: number;
  signal?: AbortSignal;
};

export function admissionFailure(host: string, supported: boolean) {
  return supported
    ? {
        errorCode: "connection_lost",
        fix: { argv: ["taube", "hosts", "connect", host], runOn: "local" },
      }
    : { errorCode: "admission_unsupported", fix: null };
}

export function qualifiedSshLauncher() {
  const ssh = spawnSync("ssh", ["-V"], {
    timeout: 500,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  return ssh.status === 0 && /^OpenSSH_9\.2p1(?:[ ,]|$)/.test(ssh.stderr ?? "");
}
