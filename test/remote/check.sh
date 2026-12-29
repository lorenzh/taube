#!/bin/bash
set -euo pipefail
export TAUBE_OFFLINE=1 TAUBE_DISPATCHER=fixture CODEX_THREAD_ID=fixture
export LOSOFT_TAUBE_HOME=/tmp/client
mkdir -p "$LOSOFT_TAUBE_HOME"
cat >"$LOSOFT_TAUBE_HOME/config.json" <<'JSON'
{"hostPolicies":{"a":{"autoConnect":true},"b":{"autoConnect":true}},"hosts":{"a":{"ssh":"pi5","labels":["vm"]},"b":{"ssh":"host-b","labels":["vm"]},"old":{"ssh":"host-b","command":["older-taube"]},"password":{"ssh":"passworduser@host-a"}}}
JSON
case_name='alias, identity, port and shell quoting'
trap 'echo "FAIL $case_name" >&2' ERR
prompt=$'quote " and \x27 and $HOME\nsecond line'
test "$(taube dispatch fixture --host a --prompt "$prompt")" = "test-acp: $prompt"
echo "PASS $case_name"
case_name='connection reuse'
socket=$(find "$LOSOFT_TAUBE_HOME/ssh" -type s | head -1)
before=$(ssh -S "$socket" -O check pi5 2>&1)
taube surfaces --host a >/dev/null
taube surfaces --host a >/dev/null
test "$before" = "$(ssh -S "$socket" -O check pi5 2>&1)"
echo "PASS $case_name"
case_name='detached worker survives a cut SSH transport'
id=$(taube dispatch slow --host a --prompt wait --detach | node -pe 'JSON.parse(require("fs").readFileSync(0)).sessionId')
ssh -S "$socket" -O exit pi5
taube sessions wait "$id" --host a --all | node -e 'if(JSON.parse(require("fs").readFileSync(0)).sessions[0].status!=="completed") process.exit(1)'
echo "PASS $case_name"
case_name='older host protocol and password-only destination'
taube hosts --json | node -e 'const {hosts}=JSON.parse(require("fs").readFileSync(0));const old=hosts.find(x=>x.name==="old");if(!old.reachable||old.compatible!==false||old.taubeVersion!=="0.6.0"||hosts.find(x=>x.name==="password").error!=="auth_required")process.exit(1)'
echo "PASS $case_name"
case_name='upload an unpushed commit and fetch its result over OpenSSH'
project=$(mktemp -d)
git init -q -b main "$project"
git -C "$project" -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m base
base=$(git -C "$project" rev-parse HEAD)
taube dispatch committer --host a --repo-local "$project" --prompt git --output json >/tmp/local-run.json
id=$(node -p 'require("/tmp/local-run.json").sessionId')
taube sessions fetch "$id" --host a --into "$project" --json >/tmp/local-result.json
test "$(git -C "$project" rev-parse HEAD)" = "$base"
test "$(git -C "$project" rev-parse "refs/taube/results/$id^")" = "$base"
test "$(git -C "$project" rev-parse "refs/taube/results/$id")" = "$(node -p 'require("/tmp/local-result.json").oid')"
echo "PASS $case_name"
case_name='automatic placement across two receivers'
for i in 1 2; do taube dispatch slow --prompt wait --host auto --host-label vm --detach >"/tmp/receipt-$i"; done
node -e 'const fs=require("fs");if(new Set([1,2].map(n=>JSON.parse(fs.readFileSync("/tmp/receipt-"+n)).host)).size!==2)process.exit(1)'
echo "PASS $case_name"
case_name='upload-only repository login'
if taube repositories check git-read:/repo.git --ref main --host a --json >/tmp/upload.json; then echo "FAIL $case_name";exit 1;fi
node -e 'const r=require("/tmp/upload.json");if(r.fetch!=="ok"||r.errorCode!=="repo_push_preflight_failed")process.exit(1)'
echo "PASS $case_name"
case_name='push completed branch'
taube dispatch committer --prompt git --host a --repo git:/repo.git --ref main --output json >/tmp/run.json
branch=$(node -p 'require("/tmp/run.json").worktree.branch')
ssh git git --git-dir=/repo.git rev-parse --verify "refs/heads/$branch"
echo "PASS $case_name"
case_name='resume and push'
id=$(node -p 'require("/tmp/run.json").sessionId')
taube sessions resume "$id" --host a --prompt git --output json >/tmp/resume.json
id=$(node -p 'require("/tmp/resume.json").sessionId')
taube sessions push "$id" --host a | node -e 'if(JSON.parse(require("fs").readFileSync(0)).delivery.status!=="pushed") process.exit(1)'
echo "PASS $case_name"
case_name='rejected push'
ssh git 'printf "#!/bin/sh\nexit 1\n" >/repo.git/hooks/pre-receive && chmod 755 /repo.git/hooks/pre-receive'
if taube dispatch committer --prompt git --host a --repo git:/repo.git --ref main --output json >/tmp/rejected.json 2>/tmp/err; then echo "FAIL $case_name";exit 1;fi
grep -q rejected /tmp/err
node -e 'const r=require("/tmp/rejected.json");if(r.pushCheck!=="dry_run_passed"||r.worktree.delivery.errorCode!=="repo_push_rejected")process.exit(1)'
echo "PASS $case_name"

ssh git 'rm /repo.git/hooks/pre-receive'
id=$(node -p 'require("/tmp/rejected.json").sessionId')
taube sessions push "$id" --host a | node -e 'if(JSON.parse(require("fs").readFileSync(0)).delivery.status!=="pushed") process.exit(1)'
