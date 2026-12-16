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

The prototype uses Linux `SO_PEERCRED`, process start evidence and the OpenSSH mux v4 session protocol. Production still needs an implementation with equivalent peer binding, approval revocation at admission, deadline propagation, streaming and cancellation. The passive CLI checks a separate mux connection and uses its result only for inventory.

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

Stop sshd in terminal 1 with Ctrl-C and remove the lab directory when the checks are complete.
