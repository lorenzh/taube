#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  "") export TAUBE_REMOTE_CHANNEL_LIMIT=0 ;;
  --channel-limit) export TAUBE_REMOTE_CHANNEL_LIMIT=1 ;;
  *) echo "Usage: $0 [--channel-limit]" >&2; exit 2 ;;
esac
test "$#" -le 1
docker info >/dev/null
docker image inspect taube-remote-test:node24 >/dev/null
export FIXTURE
FIXTURE=$(mktemp -d)
export COMPOSE_PROJECT_NAME="taube-remote-$$"
compose=(docker compose -f test/remote/compose.yaml)
trap '"${compose[@]}" down -v; rm -rf "$FIXTURE"' EXIT
cp test/remote/{check,start,check-channel-limit,record-start}.sh "$FIXTURE/"
echo '{"steps":[{"prompt":"wait","text":"done","delayMs":4000}]}' >"$FIXTURE/slow.json"
cp -a node_modules "$FIXTURE/node_modules"
bun run build
file=$(npm pack --offline --ignore-scripts --silent --pack-destination "$FIXTURE")
mv "$FIXTURE/$file" "$FIXTURE/candidate.tgz"
mkdir "$FIXTURE/old"
git archive v0.6.0 | tar xf - -C "$FIXTURE/old"
(cd "$FIXTURE/old"; ln -s ../node_modules node_modules; bun run build; file=$(npm pack --offline --ignore-scripts --silent --pack-destination "$FIXTURE"); mv "$FIXTURE/$file" "$FIXTURE/older.tgz")
for key in client-key server-key upload-key; do ssh-keygen -q -t ed25519 -N '' -f "$FIXTURE/$key"; done
read -r type key _ <"$FIXTURE/server-key.pub"
echo "host-a,[host-a]:2222,host-b,git $type $key" >"$FIXTURE/known_hosts"
if [[ $TAUBE_REMOTE_CHANNEL_LIMIT == 1 ]]; then
  "${compose[@]}" up -d --wait host-a client
  "${compose[@]}" exec -T client bash /fixture/check-channel-limit.sh
  exit
fi
"${compose[@]}" up -d --wait
"${compose[@]}" exec -T client bash /fixture/check.sh
"${compose[@]}" stop host-b
sleep 6
if "${compose[@]}" exec -T client env LOSOFT_TAUBE_HOME=/tmp/client taube hosts --json | node -e 'const b=JSON.parse(require("fs").readFileSync(0)).hosts.find(h=>h.name==="b");if(b.reachable||b.status!==null)process.exit(1)';then
 echo "PASS stopped host after cache expiry"
else echo "FAIL stopped host after cache expiry";exit 1;fi
