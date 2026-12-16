# Disposable OpenSSH admission lab

Run this lab in a throwaway Linux VM as a regular user with a working login shell. Install OpenSSH client and server, Python 3 and strace in the VM beforehand. Use a copy of this worktree. The only listener is a dedicated sshd on loopback. Keep the sshd and the two clients in foreground terminals. The lab uses a dedicated key, known-hosts file and configuration.

## Fixture check

From the repository root, run `python3 -B test/remote/test-mux-admission.py -v`. The test uses socketpairs and replaceable Unix socket inodes. It exercises mux v4 framing, kernel peer PID versus mux PID, three passed descriptors, deadline expiry, destination/configuration/generation mismatches, replacement, refusal and an uncertain result after sending a request.

## Set up the lab

From the repository root in terminal 1, create the temporary files. Use an unused loopback port if 40261 is occupied.

```bash
lab=$(mktemp -d /tmp/tb-mux.XXXXXX)
port=40261
login=$(id -un)
ssh-keygen -q -t ed25519 -N '' -f "$lab/server"
ssh-keygen -q -t ed25519 -N '' -f "$lab/client"
cp "$lab/client.pub" "$lab/authorized_keys"
printf '[127.0.0.1]:%s %s\n' "$port" "$(cut -d' ' -f1,2 "$lab/server.pub")" > "$lab/known_hosts"
cat > "$lab/sshd_config" <<EOF_CONFIG
ListenAddress 127.0.0.1
Port $port
HostKey $lab/server
PidFile $lab/sshd.pid
AuthorizedKeysFile $lab/authorized_keys
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers $login
StrictModes no
LogLevel VERBOSE
MaxSessions 1
EOF_CONFIG
cat > "$lab/ssh_config" <<EOF_CONFIG
Host lab
    HostName 127.0.0.1
    Port $port
    User $login
    UserKnownHostsFile $lab/known_hosts
    GlobalKnownHostsFile /dev/null
    StrictHostKeyChecking yes
    IdentityFile $lab/client
    IdentitiesOnly yes
    BatchMode yes
    ControlMaster yes
EOF_CONFIG
printf 'Use this lab directory in each terminal: %s\n' "$lab"
sudo /usr/sbin/sshd -t -f "$lab/sshd_config"
sudo /usr/sbin/sshd -D -E "$lab/sshd.log" -f "$lab/sshd_config"
```

Some distributions require `sudo install -d -m 0755 /run/sshd` in the disposable VM. If the test account is locked, use an unlocked disposable account. Keep public-key-only authentication enabled.

Open terminal 2 and terminal 3. Set `lab` in each to the printed literal directory. In terminal 2 run `ssh -F "$lab/ssh_config" -S "$lab/a" -MN lab`. In terminal 3 run `ssh -F "$lab/ssh_config" -S "$lab/b" -MN lab`. Check the two masters in terminal 4 with the commands below.

```bash
set -e
ssh -F "$lab/ssh_config" -S "$lab/a" -O check lab
ssh -F "$lab/ssh_config" -S "$lab/b" -O check lab
sudo awk '/Accepted publickey/{count++} END{print count+0}' "$lab/sshd.log" > "$lab/auth.before"
test "$(cat "$lab/auth.before")" -eq 2
strace -f -e trace=connect,execve -o "$lab/trace" \
  python3 -B test/remote/mux-admission.py --lab "$lab/a" "$lab/b" "$lab/journal"
test "$(cat "$lab/journal")" = ran
test "$(wc -l < "$lab/journal")" -eq 1
test "$(grep -c 'execve(' "$lab/trace")" -eq 1
if grep -E 'connect\(.*AF_INET6?' "$lab/trace"; then exit 1; fi
sudo awk '/Accepted publickey/{count++} END{print count+0}' "$lab/sshd.log" > "$lab/auth.after"
cmp "$lab/auth.before" "$lab/auth.after"
```

The driver runs one positive command through master A. It then verifies a new mux connection to A and pauses before requesting a session. It parks A's pathname, checks the absent-path case, moves B's live socket into A's pathname and exercises both the already-verified channel and a new admission using A's old generation. Both requests must be refused locally. The journal and sshd authentication counts must stay unchanged. The trace must show Unix connects only, with no SSH client launch. The driver restores the paths even on failure. Stop the foreground masters with Ctrl-C before running the persistent-master variant.

## Release evidence still required

Record the client and server versions and repeat against each supported runtime or keep admission disabled there. Exercise a real refusal with `MaxSessions 1` and an occupied channel. Verify the refusal diagnostic, no retry and no new authentication. Terminate the admitted master after a session request and verify the uncertain result with an operation journal. Exercise loss, replacement and approval revocation for every production probe and relay entry, including streamed watch, turns and permissions, before setting `generationBoundSessions` to true. A passing prototype run only establishes transport feasibility for the tested runtime.

The prototype and integrated driver use Linux `SO_PEERCRED`, process start evidence and the OpenSSH mux v4 session protocol. The integrated driver verifies the command connection under the approval lock. Cancellation uses a versioned receiver entry point on the resulting SSH session. Passive inventory uses its own mux check.

Repeat the transport check with the startup form Taube uses before drawing conclusions about production. Stop the foreground masters, then start disposable masters with the following commands while sshd is still running. The CLI's `-f` may change which process owns the listening socket relative to the PID reported by mux. Treat a PID mismatch or a missing peer process as a failed feasibility check for this startup form.

```bash
ssh -F "$lab/ssh_config" -S "$lab/a" -o ControlPersist=8h -N -f lab
ssh -F "$lab/ssh_config" -S "$lab/b" -o ControlPersist=8h -N -f lab
strace -f -e trace=connect,execve -o "$lab/persist.trace" \
  python3 -B test/remote/mux-admission.py --lab "$lab/a" "$lab/b" "$lab/persist.journal"
ssh -F "$lab/ssh_config" -S "$lab/a" -O exit lab
ssh -F "$lab/ssh_config" -S "$lab/b" -O exit lab
```

Run the two `-O exit` commands after a failed driver run as well. If a reader sees capability `false`, Monitor #111 remains local while the production evidence is collected.

## Verify the production inventory lifecycle

With the disposable sshd still running, use this wrapper to point Taube at the lab SSH configuration. The receiver deliberately uses `false` as its Taube command so the test distinguishes transport from receiver readiness.

```bash
rtk bun run build
mkdir -p "$lab/bin" "$lab/tb"
cat > "$lab/bin/ssh" <<'EOF_WRAPPER'
#!/bin/sh
exec /usr/bin/ssh -F "$TAUBE_LAB_CONFIG" "$@"
EOF_WRAPPER
chmod 700 "$lab/bin/ssh"
printf '{"hosts":{"lab":{"ssh":"lab","command":["false"]}}}\n' > "$lab/tb/config.json"
export TAUBE_LAB_CONFIG="$lab/ssh_config"
export LOSOFT_TAUBE_HOME="$lab/tb"
export PATH="$lab/bin:$PATH"

node dist/cli.js hosts --json
node dist/cli.js hosts connect lab --json
node dist/cli.js hosts --passive --connected --json
node dist/cli.js hosts --json
node dist/cli.js hosts disconnect lab --json
node dist/cli.js hosts --passive --json
```

Record `none → open → none` for lab, with a generation only on the open rows. The connected view shows an unobserved remote with null status, and active inventory reports its receiver failure independently. Check the sshd log for no added authentication during either passive call. Repeat with `disconnect lab --force` for an explicit forced exit and compare the generation with the preceding connection.

## Qualify the integrated production path

Use the isolated x86_64 Linux `6.8.0-137-generic` VM with OpenSSH 9.2p1 Debian-2+deb12u10, Node `v24.23.0` and system Python `3.11.2`. Keep the loopback sshd running. Use a disposable login account with an unused default SSH key path and known-hosts file. The driver invokes the distro executable directly and isolates its effective configuration with `-F /dev/null`. Use an explicit destination URI and the account's default key files. Build a local qualification artifact from the verified native binary. The standard build keeps the capability false. See the [evidence and outstanding qualification matrix](ssh-admission-qualification.md).

```bash
node --version
/usr/bin/python3 --version
uname -smr
dpkg-query -W openssh-client openssh-server
dpkg -V openssh-client
/usr/bin/ssh -V
sha=$(sha256sum /usr/bin/ssh | cut -d' ' -f1)
printf 'OpenSSH executable SHA-256 %s\n' "$sha"
test "$sha" = 04f2ff5f506a3f332e7adeb1478a4c551ae74acdd328e6fb5c2495664d4064e6 || exit 1
bun run build
bun build src/cli.ts --define TAUBE_MUX_QUALIFICATION=true \
  --define "TAUBE_MUX_SSH_SHA256=\"$sha\"" \
  --target=node --packages=external --outdir=dist/qualification
install -d -m 700 "$HOME/.ssh"
test ! -e "$HOME/.ssh/id_ed25519" && test ! -e "$HOME/.ssh/known_hosts" || exit 1
install -m 600 "$lab/client" "$HOME/.ssh/id_ed25519"
install -m 600 "$lab/known_hosts" "$HOME/.ssh/known_hosts"
dest="ssh://127.0.0.1:$port"
export LOSOFT_TAUBE_HOME="$lab/q"
mkdir -p "$lab/q" "$lab/receiver-home"
export TAUBE_RECEIVER_CLI="$PWD/dist/cli.js"
cat > "$lab/receiver" <<'EOF_RECEIVER'
#!/bin/sh
root=$(dirname "$0")
export LOSOFT_TAUBE_HOME="$root/receiver-home"
printf '%s\t%s\t%s\n' "$$" "$SSH_CONNECTION" "$*" >> "$root/commands"
exec node "$(cat "$root/receiver-cli")" "$@"
EOF_RECEIVER
printf '%s\n' "$TAUBE_RECEIVER_CLI" > "$lab/receiver-cli"
chmod 700 "$lab/receiver"
printf '{"hosts":{"lab":{"ssh":"%s","command":["%s/receiver"]}}}\n' "$dest" "$lab" > "$lab/q/config.json"
cli="$PWD/dist/qualification/cli.js"
auth() { sudo awk '/Accepted publickey/{n++} END{print n+0}' "$lab/sshd.log"; }
generation() {
  node "$cli" hosts --connected --json |
    jq -er 'select(.capabilities.generationBoundSessions == true) | .hosts[0].masterGeneration'
}
bound() {
  node "$cli" sessions "$@" --host lab --connected-only --master-generation "$gen"
}

node dist/cli.js hosts --passive --json | jq -e '.capabilities.generationBoundSessions == false'
node "$cli" hosts connect lab --persist forever --no-check --json
gen=$(generation)
marker=$(find "$lab/q/ssh" -name '*.connected' -print -quit)
socket=${marker%.connected}
cp "$marker" "$lab/first-marker"
jq -e --arg gen "$gen" '.generation == $gen and .launch == "detached-mux-v2"' "$marker"
pid=$(jq -r '.peer | split(":")[1]' "$marker")
owner=$(jq -r '.owner | split(":")[1]' "$marker")
ps -o pid,ppid,args -p "$pid,$owner"
sudo ss -ntp | grep "pid=$pid,"
before=$(auth)
: > "$lab/commands"
strace -f -e trace=connect,execve -o "$lab/production.trace" \
  node "$cli" sessions list --all --output json --host lab \
    --connected-only --master-generation "$gen"
test "$(wc -l < "$lab/commands")" -eq 1
test "$(auth)" -eq "$before"
if grep -E 'connect\(.*AF_INET6?|execve\("[^"]*/ssh"' "$lab/production.trace"; then exit 1; fi
cat "$lab/commands"
```

Match the source port in `commands` to the TCP connection of the recorded SSH PID. Record the PID, its parent, the process start fields, the generation and the SSH command line after the connecting CLI exits. Verify the detached child uses `-MN`, `ControlPersist=no` and `ForkAfterAuthentication=no`. Run the remaining lab commands in the same shell so `bound` retains the generation.

Start a separate foreground replacement in another terminal with `/usr/bin/ssh -F "$lab/ssh_config" -S "$lab/b" -MN lab`. Run the missing and replacement cases below. Set the authentication baseline after starting B.

```bash
before=$(auth)
mv "$socket" "$lab/parked"
! bound list --all --output json
ln "$lab/b" "$socket"
! bound list --all --output json
rm "$socket"
mv "$lab/parked" "$socket"
test "$(wc -l < "$lab/commands")" -eq 1
test "$(auth)" -eq "$before"

node "$cli" hosts disconnect lab --force --json
for attempt in $(seq 1 50); do
  test ! -S "$socket" && break
  sleep 0.1
done
test ! -S "$socket"
node "$cli" hosts connect lab --persist forever --no-check --json
old=$gen
gen=$(generation)
test "$old" != "$gen"
! node "$cli" sessions list --all --output json --host lab \
  --connected-only --master-generation "$old"
bound list --all --output json
```

Renames and hard links change socket ctime. If the restored alias fails the ownership check, disconnect still revokes approval and the supervisor drains its own master. If the alias remains after five seconds with no active sessions, record the failure and use `kill -TERM "$owner"` inside the disposable VM for cleanup. Never approve the replacement socket by editing an approval record.

To force the later race, rerun the traced production request with `-xx -e trace=sendto,connect,execve -e inject=sendto:delay_enter=5s:when=3`. The driver sends greeting, liveness probe, then session request. After the trace shows the second send, move A's published alias aside and link B's live socket in its place using the commands above. Keep the trace and receiver journal. The only acceptable outcomes are a local refusal or delivery over the already-verified A descriptor. Correlate the receiver port with A and B independently. Repeat while rotating to a new explicit generation and while holding the guard past a blocked request's deadline. A stale record replay must fail even if its PID field is updated to a distinct live process. The socketpair test covers that identity check deterministically.

For the lifecycle checks, use `hosts connect lab --persist 3s` and verify idle expiry removes its record and published alias. Repeat with `--persist forever` and verify it stays open past that interval. Run `bound watch --all --output json` as a foreground streaming client, then test graceful disconnect from another terminal. Verify the passive view closes immediately and a new command cannot enter. Verify the running watch can finish. Repeat with `--force` and verify the active channel ends. Reconnect between cases and read each new generation. With `MaxSessions 1`, hold a watch open and issue `bound list --all --output json` to exercise the refusal. Record the receiver journal and authentication count.

### Replay unsafe configuration and executable selection

Use the disposable account from the pinned lab. The following test adds a hostile configuration and PATH wrappers. It keeps the approved destination URI unchanged. Record the initial disconnection, the explicit new authentication, and the admitted command separately.

```bash
test ! -e "$HOME/.ssh/config" || exit 1
node "$cli" hosts disconnect lab --force --json
cat > "$lab/unsafe-ssh-config" <<EOF_CONFIG
Host *
    ForkAfterAuthentication yes
    ControlPersist forever
    ProxyCommand false
    LocalForward 40262 127.0.0.1:40263
    PermitLocalCommand yes
    LocalCommand touch $lab/local-command-ran
Match exec "touch $lab/match-ran"
    HostName config-only.invalid
EOF_CONFIG
printf 'Include %s\n' "$lab/unsafe-ssh-config" > "$HOME/.ssh/config"
mkdir -p "$lab/decoys"
cat > "$lab/decoys/ssh" <<'EOF_DECOY'
#!/bin/sh
printf '%s\n' "$0" >> "$TAUBE_PROFILE_SENTINEL"
exit 90
EOF_DECOY
cp "$lab/decoys/ssh" "$lab/decoys/python3"
chmod 700 "$lab/decoys/ssh" "$lab/decoys/python3"
(
  export TAUBE_PROFILE_SENTINEL="$lab/decoy-ran"
  export PATH="$lab/decoys:$PATH"
  node "$cli" hosts connect lab --persist forever --json
  gen=$(generation)
  before=$(auth)
  bound list --all --output json
  test "$(auth)" -eq "$before"
  test ! -e "$lab/match-ran"
  test ! -e "$lab/local-command-ran"
  test ! -e "$TAUBE_PROFILE_SENTINEL"
)
rm "$HOME/.ssh/config"
```

Record the new marker, the actual `/proc/PID/exe`, and the admission trace from the main lab. Repeat with a qualification artifact built with one changed SHA-256 digit and with the native executable from an unlisted package revision in its own disposable VM. Both cases must report capability false and refuse ordinary connect in the qualification artifact before invoking SSH.

### Verify forced shutdown results

Exercise `hosts disconnect lab --force --json` with an active admitted channel. OpenSSH 9.2p1 can close the mux connection after accepting termination. The driver accepts that EOF only after a complete termination request and confirmation that the pinned peer PID exited. An unreadable reply, a peer that remains alive, or an unverifiable replacement produces an error. Missing approval or an absent listener reports `not_connected`. Check that the active channel ends and that reconnect gives a new generation with usable capacity. The caller's `/tmp/exec-265-disconnect.py` is the independent real-sshd retest.

### Qualify receiver cancellation

Use a receiver built from the same worktree. Admitted requests use the private `_mux-operation-v1` entry. It reads a framed prompt and keeps the channel's input open as a lifetime signal. EOF signals SIGTERM in that specific receiver CLI, including an idle watch. A receiver without the entry rejects the request before starting the underlying operation. On local SIGTERM or deadline, the driver gives SSH up to two seconds to deliver EOF and collect exit status on the existing channel. The original deadline still governs dispatch and the start of cancellation. Graceful disconnect lets admitted operations finish. Forced disconnect closes their transport.

The caller verified that SIGTERM retired an idle watch and that a continuous receiver retired after its deadline. Replay on the merged receiver and check the receiver PID directly, with stdout still open. The receiver wrapper journals its PID and uses `exec node` so that PID identifies the running CLI. [Qualification record](ssh-admission-qualification.md)

```bash
before=$(auth)
: > "$lab/commands"
node "$cli" sessions watch --all --host lab --connected-only \
  --master-generation "$gen" --output json > "$lab/watch.jsonl" &
client=$!
for attempt in $(seq 1 50); do
  grep -q '"type":"snapshot"' "$lab/watch.jsonl" && break
  sleep 0.1
done
grep -q '"type":"snapshot"' "$lab/watch.jsonl"
peer=$(cut -f1 "$lab/commands")
kill -TERM "$client"
wait "$client" || true
for attempt in $(seq 1 50); do
  kill -0 "$peer" 2>/dev/null || break
  sleep 0.1
done
! kill -0 "$peer" 2>/dev/null
test "$(wc -l < "$lab/commands")" -eq 1
test "$(generation)" = "$gen"
bound list --all --output json
test "$(auth)" -eq "$before"
```

To repeat with continuous output, save the original receiver and install this wrapper. It delegates other commands to the original receiver. Run the same cancellation block and also confirm `watch.jsonl` contains a progress line before sending SIGTERM.

```bash
mv "$lab/receiver" "$lab/receiver-real"
printf '%s\n' "$PWD/src/remote/mux-receiver.ts" > "$lab/mux-receiver-source"
cat > "$lab/receiver" <<'EOF_RECEIVER'
#!/bin/sh
root=$(dirname "$0")
case "$2 $3" in
  'sessions watch'|'sessions wait')
    printf '%s\t%s\t%s\n' "$$" "$SSH_CONNECTION" "$*" >> "$root/commands"
    exec node --experimental-strip-types "$root/continuous.mjs" "$@" ;;
  *) exec "$root/receiver-real" "$@" ;;
esac
EOF_RECEIVER
cat > "$lab/continuous.mjs" <<'EOF_STREAM'
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const source = readFileSync(new URL("./mux-receiver-source", import.meta.url), "utf8").trim();
const { runMuxReceiver, muxReceiverEntry } = await import(pathToFileURL(source));
if (process.argv[2] !== muxReceiverEntry) process.exit(1);
await runMuxReceiver(process.argv.slice(3), async () => {
  process.stdout.write('{"type":"snapshot","sessions":[]}\n');
  setInterval(() => process.stdout.write('{"type":"progress"}\n'), 25);
  await new Promise(() => {});
});
EOF_STREAM
chmod 700 "$lab/receiver"
```

 Also run `bound wait --all --timeout-ms 300` on a receiver request that cannot finish in 300 ms, and repeat with a continuously writing fixture. Trace the local client with the same `connect,execve` filter as the list check. Verify the deadline initiates teardown, the receiver exits, and neither cancellation opens another channel or network transport. Compare PID, generation, receiver command count and authentication counters before issuing any follow-up. Other admitted session operations receive a five-minute transport budget.

### Check the chosen host through its approved master

Use a separate lab Taube home for this check so it leaves the wrapper-based cancellation fixture intact. Configure `lab` with `command` set to `["node", "/absolute/receiver/path/to/qualification/cli.js"]`. Copy the qualification bundle and its JavaScript chunks unchanged to the receiver. The matching bundle establishes the read-only inspection entry before the probe invokes it. The receiver needs `setsid` for operation-scoped shell cancellation.

With that configuration and the qualification CLI, run:

```bash
node "$cli" hosts connect lab --persist forever --no-check --json
gen=$(generation)
before=$(auth)
node "$cli" hosts check lab --connected-only --master-generation "$gen" --json |
  jq -e --arg gen "$gen" '.masterGeneration == $gen and .connection == "open" and .taube.status == "ready"'
node "$cli" sessions list --host lab --all --output json
bound list --all --output json
test "$(auth)" -eq "$before"
```

Record the validated launcher and verify the receiver home remains unchanged. Repeat the check with the old generation after reconnecting and expect `connection_lost`. On the regular build expect `admission_unsupported`. The bound probe has a five-second budget and uses the existing master for discovery and verification.

Ordinary named sessions on a managed destination use the generation observed at the start of the operation. Explicit generation tokens pin the operation to the supplied generation. With an absent, revoked or replaced approval, check for `connection_lost`, zero fresh authentication and zero retries. An expressly requested check can validate a compatible older launcher through `host-info --json`. Connect and automatic revalidation require the independently verified read-only receiver entry. Older receivers can pass the explicit environment check while still lacking the private session operation entry.



### Qualify consented setup through a separate admitted channel

Use a fresh disposable receiver account or VM with a writable absolute `HOME` and no configured `command`, managed installation for this version, or default `taube` on its login PATH. Put Node 22.13+ and npm on that PATH. The receiver needs `/bin/sh` and util-linux `setsid -w`. Build the qualification CLI as above. The synthetic npm package must contain the same version and byte-identical qualification JavaScript bundle, with `taube` linked to `dist/cli.js` in the npm prefix layout. Supply runtime dependencies from the isolated fixture as well.

Point the receiver's npm default and `@losoft` scope to the isolated registry through its disposable npm configuration. Block public registry access. A tarball can back that registry response or an offline npm fixture that checks the exact requested argv and lays out the validated tarball. The CLI continues to request the exact package spec and accepts no tarball or registry option.

With the qualification CLI and the generation from this disposable connection, run:

```bash
node "$cli" hosts connect lab --no-check --json
gen=$(generation)
node "$cli" hosts check lab --connected-only --master-generation "$gen" --no-install --json
node "$cli" hosts check lab --connected-only --master-generation "$gen" --install --json
```

The first check reports `taube_missing` with skipped setup and creates no destination setup state. The second uses separate generation-admitted channels for discovery, `taube-setup-v1`, and the published-launcher check. Discovery opens with the JSON empty string. Setup opens with the JSON string `taube-setup-v1:UUID`, matched to that operation's shell command. Only the setup channel may invoke `npm install --prefix STAGING --ignore-scripts --no-audit --no-fund @losoft/taube@VERSION`. Verify one invocation, mode-0700 staging, a versioned absolute persisted launcher, and no new SSH authentication. Repeat with an obsolete generation and with the regular build using the same flags and verify zero setup channels or npm invocations.

Run Monitor #111 using the regular CLI first. Capture passive inventory and verify zero remote session invocations. Repeat with the qualification binary and the real receiver. Record the first and subsequent operation argv, then exercise withdrawal of capability, lost approval, generation rotation and all streamed session operations. Correlate the remote command records with the approved TCP connection. Repeat with absent, false, malformed and refused capability evidence. Complete the interactive askpass checks using a disposable encrypted key and a cold known-hosts file. Production enablement requires all applicable results, including the Monitor and #263 integrations, on each proposed runtime.

Stop sshd in terminal 1 with Ctrl-C and remove the lab directory when the checks are complete.

### Qualify Monitor full replies

Use the pinned qualification CLI and rebuild the receiver from the same revision. Monitor #111 already constructs this argv in its `src/session-reply.ts` and appends the approval pair in `src/taube/qualified-remote.ts`. The prompt is stdin. The target session's recorded dispatcher is independent of the invoking Monitor caller. The invoker supplies its normal caller environment, or the CLI can take the explicit caller pair.

```bash
reply() {
  local session="$1" generation="$2"
  shift 2
  node "$cli" dispatch --session "$session" --dispatcher desk --detach --output json \
    --host lab --connected-only --master-generation "$generation" "$@"
}
printf 'first line\nsecond line\n' | reply "$running_session_id" "$gen"
printf 'continue this conversation' | reply "$completed_session_id" "$gen"
```

With a running fixture, expect one `queued` receipt carrying the original session ID, a message ID and `host:"lab"`. Check turns for exactly one complete multiline prompt. With a terminal fixture, expect one `registered` receipt for a new run whose `resumedFromSessionId` is the selected run. Check the receiver's session record for its original adapter, checkout and dispatcher, and the initiating local caller. For a terminal source using caller permission mode, append `--permission-mode deny` as Monitor does. A running source with caller permission mode remains unsupported remotely.

Replay with a mismatched dispatcher, a malformed session ID, an existing newer run, a selector such as `--alias`, and an attempted target or working-directory override. Verify no prompt or replacement run is accepted. For stale generation, save `old=$gen`, disconnect and reconnect, and invoke `printf 'stale' | reply "$running_session_id" "$old"`. For lost approval, disconnect and repeat with the formerly current generation. Both requests must fail with `connection_lost`, `promptDelivered:false`, no receiver invocation and unchanged sshd authentication counts. Trace the local client with the same `connect,execve` filter as the list check.

For ambiguous completion, arrange for the lab receiver wrapper to capture a successful queued or registered receipt while withholding stdout for that reply. Signal the local client after the capture and before publication. Confirm that the adapter or receiver journal shows just one accepted operation, no second SSH connection, and no retry. A broken transport with no trusted receipt reports `ssh_operation_uncertain` and `promptDelivered:null`. Check turns or the session list before issuing another reply. A repeated manual invocation is a new operation.

Then run the Monitor #111 PTY positive action in its `test/fixtures/openssh-111/run.sh positive` lab, or the caller's `/tmp/exec-111-actions.py positive` wrapper. Confirm the Monitor's queued notice, exact adapter payload, receiver argv, and unchanged auth count. Keep the existing runtime, capacity, and cross-component release gates.
