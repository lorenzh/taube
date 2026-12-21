#!/bin/bash
set -eu
mkdir -m 700 -p /root/.ssh /root/.taube/auth
cp /fixture/client-key /root/.ssh/fixture
cp /fixture/client-key.pub /root/.ssh/authorized_keys
install -m 600 /fixture/upload-key /root/.ssh/upload-key
cat >/usr/local/bin/upload-only <<'SCRIPT'
#!/bin/sh
[ "$SSH_ORIGINAL_COMMAND" = "git-upload-pack '/repo.git'" ] || exit 1
exec git-upload-pack /repo.git
SCRIPT
chmod 755 /usr/local/bin/upload-only
printf 'restrict,command="/usr/local/bin/upload-only" %s\n' "$(cat /fixture/upload-key.pub)" >>/root/.ssh/authorized_keys
cp /fixture/known_hosts /root/.ssh/known_hosts
chmod 600 /root/.ssh/{fixture,authorized_keys}
cat >/root/.ssh/config <<'CONFIG'
Host pi5
  HostName host-a
  Port 2222
  IdentityFile /root/.ssh/fixture
Host git-read
  HostName git
  IdentitiesOnly yes
  IdentityFile /root/.ssh/upload-key
Host * !git-read
  IdentityFile /root/.ssh/fixture
Host *
  BatchMode yes
  StrictHostKeyChecking yes
CONFIG
cp /fixture/server-key /run/host-key
chmod 600 /run/host-key
mkdir /opt/taube /opt/older
tar xzf /fixture/candidate.tgz -C /opt/taube --strip-components=1
tar xzf /fixture/older.tgz -C /opt/older --strip-components=1
ln -s /fixture/node_modules /opt/taube/node_modules
ln -s /fixture/node_modules /opt/older/node_modules
chmod 755 /opt/{taube,older}/dist/cli.js
ln -s /opt/taube/dist/cli.js /usr/local/bin/taube
ln -s /opt/older/dist/cli.js /usr/local/bin/older-taube
max_jobs=1
sshd_options=(-e)
if [[ ${TAUBE_REMOTE_CHANNEL_LIMIT:-0} == 1 ]]; then
  max_jobs=4
  sshd_options=(-o MaxSessions=2 -o LogLevel=DEBUG1 -E /run/channel-sshd.log)
  printf '%s\n' "${sshd_options[@]}" >/run/channel-sshd-options
fi
echo '{"modernDiscovery":true,"sessionEntryPoint":"load","steps":[{"prompt":"git","git":"commit","text":"ok"}]}' >/tmp/commit.json
cat >/root/.taube/config.json <<JSON
{"agents":{"committer":{"argv":["node","/opt/taube/dist/taube-test-acp.js","--scenario","/tmp/commit.json"]},"fixture":{"argv":["node","/opt/taube/dist/taube-test-acp.js"]},"slow":{"argv":["node","/opt/taube/dist/taube-test-acp.js","--scenario","/fixture/slow.json"]}},"maxSessions":$max_jobs}
JSON
for id in slow fixture; do echo '{"authenticated":true,"checkedAt":"2026-01-01T00:00:00Z"}' >"/root/.taube/auth/$id.json"; done
useradd -m passworduser
echo 'passworduser:fixture' | chpasswd
git init -q -b main /tmp/seed
git -C /tmp/seed -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m base
git clone -q --bare /tmp/seed /repo.git
exec /usr/sbin/sshd -D -p 22 -p 2222 -h /run/host-key -o PermitRootLogin=prohibit-password -o 'SetEnv=TAUBE_OFFLINE=1' -o 'PidFile=/run/sshd.pid' "${sshd_options[@]}"
