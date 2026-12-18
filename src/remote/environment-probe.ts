// Builds a POSIX environment probe and decodes its nonce-framed reply.
import { randomBytes } from "node:crypto";
import { type HostConfig, managedHostVersion } from "../dispatch-defaults.ts";
import { inspectionProof } from "./inspection.ts";
import { SshProbeError } from "./ssh-errors.ts";
import { type Probe, quote } from "./ssh-probe.ts";

const script = String.raw`
frame=$1 identity=$2 policy=$3 managed=$4 proof=$5
verifier=$6
shift 6
physical=$(pwd -P) || exit 1
resolve_command() {
  case "$1" in
    */*) found=$1 ;;
    *) found=$(command -v -- "$1") || return 1 ;;
  esac
  case "$found" in
    /*) ;;
    *) found=$physical/$found ;;
  esac
  [ -f "$found" ] && [ -x "$found" ] || return 1
}
resolve_command head || resolve_command /usr/bin/head || resolve_command /bin/head || exit 1
bounded_head=$found
capture() {
  capacity=$1
  shift
  {
    "$@" </dev/null
    printf '%s%s%s' "$frame" "$?" "$frame"
  } | "$bounded_head" -c "$capacity"
}
decode_capture() {
  case "$1" in
    *"$frame"0"$frame") captured=@{1%"$frame"0"$frame"} ;;
    *) return 1 ;;
  esac
}
cached() { case "$1" in */_npx/*) return 0 ;; esac; return 1; }
emit() { printf '%s\0' "$frame" "$@" "$frame"; }
explicit=
if [ "$#" -gt 0 ]; then
  explicit=yes
  resolve_command "$1" || found=
  shift
  explicit_path=$found
fi

platform=$(uname -s 2>/dev/null || /usr/bin/uname -s 2>/dev/null || /bin/uname -s 2>/dev/null)
case "$platform" in
  Linux|Darwin|FreeBSD|OpenBSD|NetBSD|DragonFly) ;;
  *) emit unsupported_remote_platform "$platform"; exit ;;
esac
open="$frame:PATH:"
close=":$frame:END"
login=$(capture 65536 "@{SHELL:-/bin/sh}" -lc "printf '$open%s$close' \"\$PATH\"")
decode_capture "$login" || { emit invalid_host_info "$platform"; exit; }
login=$captured
case "$login" in
  *"$open"*"$close"*) ;;
  *) emit invalid_host_info "$platform"; exit ;;
esac
login=@{login#*"$open"}
login=@{login%"$close"*}
case "$login" in *"$open"*|*"$close"*) emit invalid_host_info "$platform"; exit ;; esac
PATH=$login
export PATH
node=
if resolve_command node && ! cached "$found"; then node=$found; fi
if [ -z "$node" ] && [ "$policy" = explicit ] && ! cached "$explicit_path"; then
  case "$explicit_path" in */node|*/nodejs) node=$explicit_path ;; esac
fi
npm_path=
if resolve_command npm && ! cached "$found"; then npm_path=$found; fi
npm=no
if [ -n "$npm_path" ]; then npm=yes; fi
node_version=
if [ -n "$node" ]; then
  output=$(capture 4096 "$node" --version 2>/dev/null)
  if decode_capture "$output"; then node_version=$captured; fi
fi

check_candidate() {
  source=$1
  shift
  "$node" -e "$proof" -- "$identity" "$@" </dev/null >/dev/null 2>&1
  proof_status=$?
  [ "$proof_status" -ne 2 ] || return 2
  if [ "$proof_status" -eq 0 ]; then
    inspect=_inspect-host-v1
  elif [ "$policy" = explicit ]; then
    inspect=host-info
  else
    unusable=inspection_unsupported
    return 1
  fi
  output=$(capture 4096 "$@" --version)
  decode_capture "$output" || return 1
  version=$captured
  if [ "$inspect" = _inspect-host-v1 ]; then
    output=$(capture 196608 "$@" "$inspect")
  else
    output=$(capture 196608 "$@" "$inspect" --json)
  fi
  decode_capture "$output" || return 1
  info=$captured
  if printf '%s' "$info" | "$node" -e "$verifier" -- "$version" >/dev/null 2>&1; then
    emit ready "$platform" "$login" "$node_version" "$npm" "$source" "$version" "$info" "$inspect" "$@"
    exit
  fi
  if [ "$source" = configured ]; then
    emit ready "$platform" "$login" "$node_version" "$npm" "$source" "$version" "$info" "$inspect" "$@"
    exit
  fi
  if [ -z "$failed_info" ]; then failed_info=$info failed_version=$version; fi
  malformed=yes
  return 1
}

supported_node() {
  "$node" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' </dev/null >/dev/null 2>&1
}
if [ -n "$explicit" ] && { [ -z "$explicit_path" ] || cached "$explicit_path"; }; then
  emit remote_command_failed "$platform" "$node_version"; exit
fi
unusable=taube_failed
home=
case "$HOME" in
  /*) home=$(cd -P -- "$HOME" 2>/dev/null && printf '%s.' "$PWD") || home=
      home=@{home%.} ;;
esac
managed_dir=@{home:-$HOME}/.taube/cli/$managed
managed_path=$managed_dir/bin/taube
if [ ! -e "$managed_path" ] && [ ! -L "$managed_path" ]; then
  managed_path=$managed_dir/node_modules/.bin/taube
fi
if [ ! -e "$managed_path" ] && [ ! -L "$managed_path" ]; then
  managed_path=$managed_dir/taube
fi
potential=
if [ -n "$explicit" ] || [ -e "$managed_path" ] || [ -L "$managed_path" ]; then potential=yes; fi
rest=$login:
while [ -z "$explicit" ] && [ -n "$rest" ]; do
  dir=@{rest%%:*}
  rest=@{rest#*:}
  path=@{dir:-.}/taube
  if ! cached "$path" && { [ -e "$path" ] || [ -L "$path" ]; }; then
    potential=yes
    break
  fi
done
if [ -z "$potential" ]; then
  if [ -e "$managed_dir" ] || [ -L "$managed_dir" ]; then
    emit taube_failed "$platform" "$node_version"; exit
  fi
  [ -n "$home" ] || { emit taube_failed "$platform" "$node_version"; exit; }
  searchable() {
    parent=$1
    while [ "$parent" != / ] && [ "$parent" != . ]; do
      if [ -e "$parent" ] || [ -L "$parent" ]; then
        [ -d "$parent" ] && [ -x "$parent" ] || return 1
      fi
      parent=@{parent%/*}
      parent=@{parent:-/}
    done
  }
  searchable "$managed_dir" || { emit taube_failed "$platform" "$node_version"; exit; }
  rest=$login:
  while [ -n "$rest" ]; do
    dir=@{rest%%:*}
    rest=@{rest#*:}
    case "$dir" in /*) ;; *) dir=$physical/$dir ;; esac
    searchable "$dir" || { emit taube_failed "$platform" "$node_version"; exit; }
  done
  supported=no
  if [ -n "$node_version" ] && supported_node; then supported=yes; fi
  emit taube_missing "$platform" "$node_version" "$home" "$login" "$node" "$npm_path" "$supported"
  exit
fi
if [ -z "$node_version" ]; then emit node_missing "$platform"; exit; fi
supported_node ||
  { emit node_too_old "$platform" "$node_version"; exit; }
if [ -n "$explicit" ]; then
  check_candidate configured "$explicit_path" "$@"
  [ "$unusable" = inspection_unsupported ] || unusable=remote_command_failed
  emit "$unusable" "$platform" "$node_version"
  exit
fi
bad=
if [ -e "$managed_path" ] || [ -L "$managed_path" ]; then
  if resolve_command "$managed_path"; then
    check_candidate versioned "$found"
    [ "$?" -eq 2 ] || bad=yes
  else bad=yes
  fi
fi
rest=$login:
while [ -n "$rest" ]; do
  dir=@{rest%%:*}
  rest=@{rest#*:}
  path=@{dir:-.}/taube
  if cached "$path" || { [ ! -e "$path" ] && [ ! -L "$path" ]; }; then continue; fi
  if resolve_command "$path"; then
    check_candidate login-path "$found"
    [ "$?" -eq 2 ] || bad=yes
  else bad=yes
  fi
done
if [ -n "$malformed" ]; then
  emit invalid_candidate "$platform" "$node_version" "$failed_version" "$failed_info"
  exit
fi
if [ -z "$bad" ]; then unusable=taube_missing; fi
emit "$unusable" "$platform" "$node_version"
`.replaceAll("@{", "${");

// Keep fallback decisions in the same round trip. The caller still applies
// the shared protocol reader before it accepts any candidate.
export const candidateVerifier = String.raw`
try {
  const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const version = process.argv[1].trim();
  const status = input.status;
  const record = value => value && typeof value === "object" && !Array.isArray(value);
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const slots = value => record(value) && count(value.used) &&
    (value.limit === null || count(value.limit)) &&
    (value.free === null || count(value.free));
  if (!/^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) ||
      input.protocolVersion !== 1 ||
      (input.taubeVersion != null && typeof input.taubeVersion !== "string") ||
      !record(status) || !slots(status.slots) || !record(status.targetSlots) ||
      !Object.values(status.targetSlots).every(slots) ||
      !record(status.targetPools) || !Object.values(status.targetPools).every(pool => typeof pool === "string") ||
      !Array.isArray(status.adapters) ||
      !status.adapters.every(adapter => record(adapter) && typeof adapter.id === "string"))
    process.exit(1);
} catch { process.exit(1); }
`;

// Session tracking and the caller's dispatch variables travel as leading
// assignments of the remote command line.
function probeAssignments(options: {
  tracking?: string[];
  env?: Record<string, string>;
}) {
  const vars = { ...options.env };
  if (options.tracking)
    vars.TAUBE_TRACK_SESSIONS = JSON.stringify(options.tracking);
  return Object.entries(vars).map(([key, value]) => `${key}=${quote(value)}`);
}

// The environment probe proves a launch environment. It carries session
// tracking and nothing the receiver could act on.
export function environmentCommand(
  config: HostConfig,
  implicit: boolean,
  identity: string,
  options: { tracking?: string[] } = {},
) {
  const frame = `taube-${randomBytes(18).toString("hex")}`;
  const prefix = probeAssignments(options)
    .map((assignment) => `${assignment} `)
    .join("");
  return {
    frame,
    command: [
      "/bin/sh",
      "-c",
      script,
      "taube-check",
      frame,
      identity,
      implicit ? "implicit" : "explicit",
      managedHostVersion,
      inspectionProof,
      candidateVerifier,
      ...(config.command ?? []),
    ]
      .map(quote)
      .join(" ")
      .replace(/^/, prefix),
  };
}

export function readFrame(reply: Probe, frame: string) {
  if (reply.timedOut) throw new SshProbeError("probe timeout", "timeout");
  if (reply.overflow || Buffer.byteLength(reply.stdout) > 256 * 1024)
    throw new SshProbeError(
      "Probe output exceeded its limit",
      "invalid_host_info",
    );
  if (reply.code === 255)
    throw new SshProbeError("SSH command failed", "unreachable");
  const fields = reply.stdout.split("\0");
  if (
    reply.code !== 0 ||
    fields.shift() !== frame ||
    fields.pop() !== "" ||
    fields.pop() !== frame ||
    fields.includes(frame) ||
    fields.length < 2
  )
    throw new SshProbeError(
      "Invalid environment probe reply",
      "invalid_host_info",
    );
  return fields;
}

// The proven entry identifies the shipped receiver before invoking it. A
// verified older receiver has no such entry, so an expressly requested
// inspection reuses the `host-info` that the explicit check accepted and
// claims no read-only guarantee.
const provenEntry = `
identity=$1 proof=$2
shift 2
node -e "$proof" -- "$identity" "$@" >/dev/null 2>&1 || exit 78
exec "$@" _inspect-host-v1
`;
const legacyEntry = `
exec "$@" host-info --json
`;

export function checkedInspection(
  plan: import("./launch-state.ts").LaunchPlan,
  identity: string,
  options: {
    tracking?: string[];
    readOnly?: boolean;
    env?: Record<string, string>;
  } = {},
) {
  const readOnly = options.readOnly ?? true;
  const body = `
PATH=$1
export PATH
shift 1
${(readOnly ? provenEntry : legacyEntry).trim()}
`;
  return [
    ...probeAssignments(options),
    ...[
      "/bin/sh",
      "-c",
      body,
      "taube-inspect",
      plan.loginPath,
      ...(readOnly ? [identity, inspectionProof] : []),
      ...plan.command,
    ].map(quote),
  ].join(" ");
}
