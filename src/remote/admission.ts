// Shared request and failure contract for master-authorized probes and relays.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { release } from "node:os";
import {
  acceptsQualifiedPython,
  matchesQualifiedPlatform,
  productionAdmissionApproved,
  qualifiedMuxRuntime,
} from "./qualification-policy.ts";

declare const TAUBE_MUX_QUALIFICATION: boolean;
declare const TAUBE_MUX_SSH_SHA256: string;

export const muxSsh = "/usr/bin/ssh";
export const muxSshAdd = "/usr/bin/ssh-add";
export const muxPython = "/usr/bin/python3";
export const detachedLaunch = "detached-mux-v2";
// The driver is one Python program in two files, each within the file-size
// rule. The appended part defines the entry point, so the order is fixed.
export const muxDriverParts = ["mux-driver.py", "mux-launch.py"];

export function qualificationBuild() {
  return (
    typeof TAUBE_MUX_QUALIFICATION !== "undefined" &&
    TAUBE_MUX_QUALIFICATION === true
  );
}

export function matchesCandidateImage(image: Buffer, sha256: string) {
  return (
    image.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
    image.includes(Buffer.from("OpenSSH_9.2p1 Debian-2+deb12u10\0")) &&
    createHash("sha256").update(image).digest("hex") === sha256
  );
}

function readCandidate(sha256: string) {
  const descriptor = openSync(muxSsh, "r");
  try {
    const info = fstatSync(descriptor, { bigint: true });
    if (!info.isFile() || info.uid !== 0n || (info.mode & 0o022n) !== 0n)
      return;
    if (!matchesCandidateImage(readFileSync(descriptor), sha256)) return;
    return { inode: `${info.dev}:${info.ino}`, sha256 };
  } finally {
    closeSync(descriptor);
  }
}

function detectCandidateRuntime() {
  if (
    process.versions.bun !== undefined ||
    process.versions.electron !== undefined ||
    !matchesQualifiedPlatform({
      platform: process.platform,
      arch: process.arch,
      kernel: release(),
      node: process.versions.node,
    })
  )
    return;
  const sha256 = qualifiedMuxRuntime.sshSha256;
  if (
    qualificationBuild() &&
    (typeof TAUBE_MUX_SSH_SHA256 === "undefined" ||
      TAUBE_MUX_SSH_SHA256 !== sha256)
  )
    return;
  try {
    const ssh = readCandidate(sha256);
    if (!ssh) return;
    const python = spawnSync(
      muxPython,
      [
        "-I",
        "-B",
        "-c",
        "import ctypes, fcntl, hashlib, os, select, socket, sys; assert os.O_PATH and select.POLLRDHUP and socket.SO_PEERCRED; os.close(os.pidfd_open(os.getpid())); print('.'.join(map(str, sys.version_info[:3])))",
      ],
      { encoding: "utf8", timeout: 500, killSignal: "SIGKILL" },
    );
    if (python.status === 0 && acceptsQualifiedPython(python.stdout.trim()))
      return ssh;
  } catch {
    // Unsupported binaries or unavailable runtime facilities fail closed.
  }
}

let runtime: ReturnType<typeof detectCandidateRuntime> | null;
export function muxExecutable() {
  if (!productionAdmissionApproved && !qualificationBuild()) return;
  if (runtime === undefined) runtime = detectCandidateRuntime() ?? null;
  return runtime ?? undefined;
}

export function muxQualification() {
  return muxExecutable() !== undefined;
}

export const generationBoundSessions = muxQualification;

export function isManagedDestination(destination: string) {
  const uri = URL.parse(destination);
  return (
    uri?.protocol === "ssh:" &&
    !!uri.hostname &&
    !uri.password &&
    (uri.pathname === "" || uri.pathname === "/") &&
    !uri.search &&
    !uri.hash
  );
}

// A qualification artifact must fail closed even when its runtime is
// unqualified. A normal release uses the managed path only when supported.
export function usesManagedAdmission(destination: string) {
  return (
    isManagedDestination(destination) &&
    (qualificationBuild() || muxQualification())
  );
}

export function managedSshArgs(destination: string) {
  if (!isManagedDestination(destination))
    throw new Error(
      "admission_unsupported: managed SSH requires an explicit ssh:// destination",
    );
  return [
    muxSsh,
    "-F",
    "/dev/null",
    "-o",
    "BatchMode=no",
    "-o",
    "ControlPersist=no",
    "-o",
    "ForkAfterAuthentication=no",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "-MN",
    "--",
    destination,
  ];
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
        errorCode: "connection_lost" as const,
        fix: { argv: ["taube", "hosts", "connect", host], runOn: "local" },
      }
    : { errorCode: "admission_unsupported" as const, fix: null };
}
