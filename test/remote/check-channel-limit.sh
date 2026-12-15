#!/bin/bash
set -euo pipefail

export TAUBE_OFFLINE=1 TAUBE_DISPATCHER=fixture CODEX_THREAD_ID=fixture
export LOSOFT_TAUBE_HOME=/tmp/channel-client
mkdir -p "$LOSOFT_TAUBE_HOME"
cat >"$LOSOFT_TAUBE_HOME/config.json" <<'JSON'
{"hosts":{"limited":{"ssh":"pi5","command":["bash","/fixture/record-start.sh"]}}}
JSON

phase=setup
watch_pid=
holder_pid=
cleanup() {
  local status=$?
  if (( status != 0 )); then
    echo "FAIL shared SSH channel limit ($phase)" >&2
    for diagnostic in watch.err holder.err; do
      if [[ -s $diagnostic ]]; then cat "$diagnostic" >&2; fi
    done
  fi
  for pid in "$holder_pid" "$watch_pid"; do
    if [[ -n $pid ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  timeout -k 2s 5s taube hosts disconnect limited --force >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Read receiver evidence over a separate connection so it cannot consume a
# channel on the master under test.
observe() {
  timeout -k 2s 8s ssh -o ControlMaster=no -o ControlPath=none pi5 "$@"
}
count_starts() {
  awk -v operation="$1" '$1 == operation { count++ } END { print count+0 }'
}
connection_for() {
  awk -v operation="$1" '$1 == operation { $1=""; print }'
}
await_output() {
  local pattern=$1 file=$2
  for ((attempt=0; attempt<100; attempt++)); do
    if grep -Fq "$pattern" "$file"; then return 0; fi
    sleep 0.1
  done
  return 1
}

cd "$LOSOFT_TAUBE_HOME"
phase='effective policy and baseline capacity'
ssh -V
policy=$(observe 'set -- $SSH_CONNECTION
  bash -c '\''mapfile -t options </run/channel-sshd-options
    /usr/sbin/sshd -T -h /run/host-key "${options[@]}" -C "user=root,host=client,addr=$1,laddr=$3,lport=$4"'\'' bash "$@" |
    grep "^maxsessions "')
echo "Effective sshd policy: $policy"
test "$policy" = 'maxsessions 2'
observe 'taube host-info --json' | node -e '
  const { status } = JSON.parse(require("fs").readFileSync(0));
  console.log("Taube slots: " + JSON.stringify(status.slots));
  if (status.slots.limit !== 4 || status.slots.free !== 4) process.exit(1);'

phase='fill the explicitly connected master'
timeout -k 2s 20s taube hosts connect limited --json
sockets=()
mapfile -t sockets < <(find ssh -type s)
test "${#sockets[@]}" -eq 1
socket="$PWD/${sockets[0]}"
master_check() {
  timeout -k 2s 5s ssh -S "$socket" -O check pi5 2>&1
}
master=$(master_check)
timeout -k 2s 120s taube sessions watch --all --host limited >watch.out 2>watch.err &
watch_pid=$!
await_output '"type":"snapshot"' watch.out
mkfifo holder.in
exec {holder_input}<>holder.in
timeout -k 2s 120s ssh -S "$socket" -o ControlMaster=no pi5 \
  bash /fixture/record-start.sh hold-channel <holder.in {holder_input}>&- >holder.out 2>holder.err &
holder_pid=$!
await_output ready holder.out
starts=$(observe 'cat /run/channel-starts')
watch_connection=$(connection_for sessions-watch <<<"$starts")
test -n "$watch_connection"
test "$watch_connection" = "$(connection_for hold-channel <<<"$starts")"
test "$master" = "$(master_check)"
echo 'Watch and holder started on the same connection; the master PID is unchanged.'

refusal_count() {
  observe "awk '/^no more sessions[[:space:]]*\$/ { count++ } END { print count+0 }' /run/channel-sshd.log"
}
refusals_before=$(refusal_count)
phase='attempt a relay and a dispatch while both channels are occupied'
relay_status=0
dispatch_status=0
SECONDS=0
timeout -k 2s 10s taube sessions list --host limited >overflow-list.out 2>overflow-list.err ||
  relay_status=$?
echo "Overflow relay exit=$relay_status elapsed=${SECONDS}s"
cat overflow-list.err
SECONDS=0
timeout -k 2s 10s taube dispatch fixture --host limited --prompt overflow \
  --request-id channel-overflow >overflow-dispatch.out 2>overflow-dispatch.err ||
  dispatch_status=$?
echo "Overflow dispatch exit=$dispatch_status elapsed=${SECONDS}s"
cat overflow-dispatch.err
refusals_after=$(refusal_count)
echo "Overflow receiver refusals: $((refusals_after - refusals_before))"
starts=$(observe 'cat /run/channel-starts')
relay_starts=$(count_starts sessions-list <<<"$starts")
probe_starts=$(count_starts host-info <<<"$starts")
dispatch_starts=$(count_starts dispatch <<<"$starts")
echo "Overflow receiver starts: list=$relay_starts probe=$probe_starts dispatch=$dispatch_starts"
awk -v master="$watch_connection" '
  $1 != "sessions-watch" && $1 != "hold-channel" {
    operation = $1; $1 = ""
    print "Overflow " operation " used " ($0 == master ? "the shared" : "another") " connection"
  }' <<<"$starts"
echo 'Receiver sshd session and channel log through overflow:'
observe 'test -s /run/channel-sshd.log &&
  grep -Ei "session|channel.*(open|fail)" /run/channel-sshd.log |
  sed -E "s/( for root from | from | Address )[[:alnum:].:% -]+/ [fixture endpoint]/g"'

phase='release the holder and dispatch again'
kill -0 "$holder_pid" "$watch_pid"
test "$master" = "$(master_check)"
exec {holder_input}>&-
wait "$holder_pid"
holder_pid=
answer=$(timeout -k 2s 10s taube dispatch fixture --host limited --prompt recovery \
  --request-id channel-recovery)
test "$answer" = 'test-acp: recovery'
await_output '"requestId":"channel-recovery"' watch.out
kill -0 "$watch_pid"
test "$master" = "$(master_check)"
starts=$(observe 'cat /run/channel-starts')
test "$(count_starts dispatch <<<"$starts")" -eq "$((dispatch_starts + 1))"
test "$(connection_for host-info <<<"$starts" | tail -n 1)" = "$watch_connection"
test "$(connection_for dispatch <<<"$starts" | tail -n 1)" = "$watch_connection"
echo 'Recovery dispatch started once on the same master; the original watch saw its session.'

phase='check bounded refusal and zero overflow starts'
for status in "$relay_status" "$dispatch_status"; do
  (( status > 0 && status < 124 ))
done
grep -q '^taube: ssh_channel_refused\.' overflow-list.err
grep -q '^taube: ssh_channel_refused\.' overflow-dispatch.err
test "$((refusals_after - refusals_before))" -eq 2
test "$relay_starts" -eq 0
test "$probe_starts" -eq 0
test "$dispatch_starts" -eq 0
echo 'PASS both overflow calls reported ssh_channel_refused after sshd refused their channels without starting a receiver command.'
