# Remote hosts

> **Experimental** — Remote-host flags, JSON fields and configuration keys may change without a major version. For unattended use, authenticate with an SSH key loaded into an agent. For interactive authentication, run `taube hosts connect NAME` in a terminal.

Dispatch examples assume a [detected caller](cli.md#identify-the-calling-conversation). In a plain shell add `--caller-harness shell --caller-session-id SHELL_ID` with the same shell session ID on dispatch, replay and route release. Run a job remotely only on explicit request. Confirm the destination and what may leave the caller, including prompts, attachments and Git history. Discovery authorizes no job. If a connection needs interactive authentication or host key confirmation, have the user connect in their terminal.

## Connect and check a host

First check `taube hosts --passive --json` for existing hosts and the local connection capabilities. The examples below use ordinary OpenSSH with the alias `pi5` from `~/.ssh/config`, where you can set User, Port, IdentityFile and ProxyJump. For a runtime with `generationBoundSessions` enabled, see [managed connections](#bind-a-command-to-an-open-connection).

Choose an unused name and run these commands in a terminal. They separate connecting from checking the launcher.

```sh
taube config set hosts.build-a '{"ssh":"pi5","description":"Linux build","labels":["linux"]}'
taube hosts connect build-a --no-check
taube hosts check build-a --no-install --skip-auth --json
```

Only `ssh` is required. Names accept 1–64 ASCII letters, digits, underscores and hyphens, beginning with a letter or digit. Taube reserves `local` and `auto`. Omit `command` for managed installation and login PATH discovery. An explicit `["taube"]` uses the ordinary SSH batch lookup for the launcher.

Ordinary SSH commands run in batch mode. For `auth_required` or `host_key_unknown`, connect in a terminal and verify the host key for each hop. For `host_key_changed` or `host_key_verification_failed`, stop and verify the fingerprint independently. Base recovery on [errorCode and the suggested fix](cli.md#remote-hosts).

Connect opens or reuses an SSH master and normally runs a check. Read `check` separately from `status` in JSON. A failed check can leave the connection open. For `admission_unsupported` on connect, run the explicit check above. The example uses `--no-check` to skip automatic discovery. Key prompts are independent.

- **Launcher.** Check verifies the remote launcher and login PATH and saves a private launch plan. A changed configuration or failed recheck requires revalidation. For `taube_missing`, run `taube hosts check build-a --skip-auth` in a terminal. Review the destination, exact local CLI version, directory and npm command. Enter declines. The `--no-install` flag suppresses the offer. Only with approval for that installation, run `taube hosts check build-a --install --skip-auth` to install without prompting. It needs Node 22.13+ and npm on the login PATH. Old versions stay under `~/.taube/cli` for running sessions.
- **Adapter login.** Without `--skip-auth`, a successful check on its own or during connect starts authentication probes for eligible installed adapters. To refresh just one, run `taube auth check codex --host build-a`. This saves an observation on the receiver. For `adapter_auth_required`, sign in there and recheck. For `auth_check_failed`, fix the probe and retry. Failed, unknown and missing checks exclude the adapter from automatic placement. A successful dispatch turn also records a positive observation.
- **Keys.** [Installing a public key](#ssh-key-login) on the destination and [retaining a key in your agent](#ssh-agent-status) are separate choices. Neither grants permission to open future connections for automatic placement.

Set `--persist 30m` on a new connection to change the default eight-hour idle limit, or `--persist forever` to remove it. Keepalives run every 30 seconds. After about 90 seconds without a reply, reconnect. Use `taube hosts disconnect build-a` to let active commands finish or add `--force` to close immediately.

## Inspect hosts and adapters

| Goal | Command and effect |
| --- | --- |
| See only local targets | `taube surfaces --host local` skips host discovery. |
| Find configured hosts | `taube surfaces` keeps `targets[]` local. In `hosts[]`, only open approved connections or hosts approved for fresh connections get probes. Skipped and failed probes have null targets. |
| Probe explicitly | `taube surfaces --host build-a --full` queries one receiver. Use `taube surfaces --all-hosts` only to probe every configured destination. |
| Check connections locally | `taube hosts --passive --json` checks local control sockets and can reuse cached local status. Remote status stays unprobed. It runs no remote command but can sanitize or invalidate the local cache. `taube hosts --connected` shows only approved open remotes. |
| Check capacity | `taube hosts --json` actively probes local and configured hosts in parallel with a three-second deadline and reuses eligible results for up to five seconds. Inspect protocol compatibility, load, free memory and disk, and global and target slots. |

`connection` is checked on each inventory call. An `open` master can exist without Taube. A temporary probe leaves `none`. For a null remote connection inspect `connectionErrorCode`. A passive row with no eligible observation reports `probeStatus: "not_probed"`.

On the receiver, `taube host-info --json` shows the protocol and local status. Look up `targetPools[TARGET]` in `targetSlots`. A null limit means unlimited. An adapter can be available via `npx` or `uvx` on demand. Check `installedOnlyEligible` for jobs that require an existing launcher. Older receivers with only a boolean login flag lack the evidence needed for automatic selection.

### Bind a command to an open connection

When the local inventory reports `capabilities.generationBoundSessions: true`, `hosts connect` requires an explicit destination such as `ssh://user@build.example.org`. This managed connection ignores SSH config files. Use it for host checks and existing sessions. A fresh dispatch to this managed destination fails with `admission_unsupported`. The dispatch examples below assume ordinary OpenSSH.

For a managed host named `build-b`, run `taube hosts connect build-b --no-install --skip-auth` in a terminal. Read `masterGeneration` from its approved open row in `taube hosts --connected --json`. Substitute that value for `GENERATION` to require that exact connection.

```sh
taube sessions list --host build-b --connected-only --master-generation GENERATION
```

To bind a launcher check, add the same `--connected-only --master-generation GENERATION` pair to `taube hosts check build-b --no-install --skip-auth`.

An unsupported runtime returns `admission_unsupported`. If binding is required, use a supported runtime. For `connection_lost`, reconnect, verify the new generation and inspect any uncertain job before retrying. For `ssh_channel_refused`, other channels can still be active. Free one, batch waits, use detached dispatches or ask the SSH administrator about `MaxSessions`.

## Choose a host

Omit `--host` for local work. Naming `--host build-a` explicitly selects that destination. For `--host auto`, connect to each approved candidate first. Only with separate permission for future connections, run `taube config set hostPolicies.build-a.autoConnect true`. Revoke that policy with `taube config unset hostPolicies.build-a.autoConnect`. Disconnect separately to close an existing master.

Remote dispatch requires effective `--permission-mode deny`, even when automatic placement selects local. The caller supplies defaults. Use `--no-allow` to clear configured allowances and `--installed-only` to prevent adapter downloads. Obtain separate consent for installation. The adapter resolves the model and [session mode](permissions.md#session-mode-and-permission-mode) in its execution directory. Deny governs ACP permission requests. It provides no sandbox.

```sh
taube dispatch codex --host auto --host-label linux --host-wait-ms 5000 \
  --permission-mode deny --detach --request-id review --prompt-file task.md
```

- Use one positional target for automatic placement. Repeat `--host-label` to require every label. Without labels, local is also a candidate. Give single values such as `--host`, `--host-wait-ms`, `--repo` and `--ref` only once.
- Placement requires compatible inspection, an available launcher, a successful login observation with `authenticated: true`, `checkStatus: "ok"` and `authState` of `authenticated` or `not_required`, and space in both slot pools. Unlimited capacity ranks first, then free slots, free memory and host name. If configured on both sides, global limits must agree. The receiver enforces its own queue.
- For placement diagnostics, include `--output json` on dispatch. On `no_eligible_host` (`No eligible host.`), inspect each host’s [rejection reason and fix](troubleshooting.md#a-remote-host-fails) under `hosts` before taking action. For `connection_required`, connect explicitly. For `no_free_slot`, increase `--host-wait-ms` from its default of zero. Login denials, host key errors and a missing Taube installation require intervention.

## Choose a checkout

Without a repository option, the receiver resolves `--cwd` on its own filesystem, normally starting in the SSH login directory. Use `--worktree` in an existing checkout to isolate edits from its HEAD or choose `--worktree-base REF`. Uncommitted files stay behind. Forwarded worktrees report `dirtyAtStart: false` even if that checkout is dirty. See [worktree samples](cli.md#dispatch-in-a-git-worktree).

For a fresh managed checkout, choose one of the transfers below in place of `--cwd` and `--worktree`. Both default to the host launcher. If Taube skips the checkout’s `.acpxrc.json`, look for `project_launcher_ignored` in `worktree.notes`. Use `--allow-project-launcher` only after reviewing and approving the adapter command in that ref. It runs with the receiving account’s privileges. Use an isolated account for untrusted code and upgrade both CLIs if the receiver cannot enforce this policy.

Use a fresh dispatcher per batch, keep it for retries and collection, and replace `ID` with the receipt’s `sessionId`.

### Deliver a branch

Choose this route only if publishing a run branch is intended. Configure Git credentials on the receiver separately from the caller’s SSH login. Use a URL without embedded credentials or a receiver path. The exact spelling identifies the bare cache. Omit HTTPS user information, even a username alone. Set up a credential helper on the receiver instead. Use the final destination directly. Taube rejects destination rewrites and custom executable filters in managed repositories. Git LFS files stay as pointers in managed checkouts.

```sh
batch="review-$(date +%Y%m%d-%H%M%S)-$$"
repo=git@example.org:team/project.git
taube repositories check "$repo" --ref main --host build-a --json
```

Omitting `--host build-a` checks Git access locally. Check fetch and push access on the intended receiver before dispatch. The check can populate the cache and creates no upstream branch. A successful dry run cannot guarantee that hooks or branch rules will accept the actual push. For `repo_config_unsafe`, inspect [Git configuration and cache ownership](cli.md#managed-repository-transfers) before retrying.

```sh
taube dispatch codex --host build-a --repo "$repo" --ref main --dispatcher "$batch" \
  --permission-mode deny --detach --request-id review --prompt-file task.md
taube sessions wait --request-id review --host build-a --dispatcher "$batch" --exact --include-result
```

Taube repeats the access check before launching the adapter. A completed run pushes its branch even without new commits. Follow-ups and resumes reuse the branch. Each run pins its own commit. Check both the session outcome and `worktree.delivery`. Uncommitted files stay on the receiver.

If the final push hangs, `taube sessions stop ID --host build-a --dispatcher "$batch"` can interrupt it. Wait again. The session can remain `completed` with delivery `failed`. Check the upstream branch and the [pinned result](cli.md#repository-results). An explicit retry can publish a partial result from a failed or interrupted run. Review the pinned commit and confirm publication first. After fixing access or a rejection, retry delivery without restarting the agent.

```sh
taube sessions push ID --host build-a --dispatcher "$batch"
```

Older records without a stored destination can resume but cannot infer a push target from the worktree path.

### Send an unpushed commit

Choose one positional target and a trusted named host. The receiver gets the selected commit’s history without an origin. Use a complete local clone. The default ref is HEAD. Staged and unstaged changes, untracked and ignored files, stashes, submodule repositories and Git LFS objects stay behind.

```sh
batch="transfer-$(date +%Y%m%d-%H%M%S)-$$"
taube dispatch codex --host build-a --repo-local . --ref HEAD --dispatcher "$batch" \
  --permission-mode deny --detach --request-id patch --prompt-file task.md
taube sessions wait --request-id patch --host build-a --dispatcher "$batch" --exact --include-result
taube sessions fetch ID --host build-a --dispatcher "$batch" --into . --json
```

After a lost dispatch receipt, retry with the same commit, caller, dispatcher, request ID and inputs. Fetch into a repository containing the base commit and using the same Git object format. If the acknowledgement is lost, repeat the fetch. A conflicting ref stops it. Review the returned `localRef` before merging. Fetch leaves your branch, index and working files alone.

### Prepare a fresh worktree

On the receiver, review and define a [setup profile](cli.md#worktree-setup-profiles). For example, with a trusted project and Make installed outside the checkout, use `taube config set setupProfiles.prepare '{"argv":["make","prepare"],"timeoutMs":300000}'`. Review the Makefile first. The profile runs project code even under deny.

After approval, add `--setup prepare` to a new named-host dispatch with `--worktree`, `--repo` or `--repo-local`. Automatic placement is unavailable. Setup runs once after admission and before adapter startup. Follow-ups retain its record. If setup fails, inspect `setup.status`, `setup.errorCode` and the private receiver log under `~/.taube/setup-logs/SESSION_ID.log` when available.

### Clean up receiver storage

```sh
taube repositories list --host build-a --json
taube repositories prune --id CACHE_ID --host build-a --json
```

List measures the caches afresh. Replace `CACHE_ID` with one inventory ID. Host inventory shows cached measurements only. A null size is unknown. A preview can succeed with `action: "kept"`. Check the reasons for active sessions across dispatchers, claims, unverifiable ownership, orphaned worktrees or refs without matching push or fetch evidence.

Resolve delivery first and preserve the session records that prove it. Preview [session and worktree pruning](cli.md#remove-a-dispatch-worktree) separately with `taube sessions prune --host build-a --dispatcher "$batch" --older-than 30d`. Age-based pruning retains dirty or advanced worktrees. Applying explicit `--remove-worktree ID` discards local changes, including untracked files. Only add `--discard-commits` if you also intend to discard commits.

Refresh the inventory and preview again. Only after approving removal, add `--apply` to the repository prune command. Taube [rechecks one generation](cli.md#removing-one-repository) under lock and leaves upstream refs intact.

## Run a batch

Automatic placement rejects groups. A remote group runs together on one named host. Use `--detach --group NAME --target A --target B --host build-a`. To distribute jobs, dispatch each separately with a distinct request ID. Keep each receipt’s host and wait once per host.

```sh
batch="batch-$(date +%Y%m%d-%H%M%S)-$$"
taube dispatch codex --host auto --permission-mode deny --dispatcher "$batch" --detach --request-id api --prompt-file api.md
taube dispatch claude --host auto --permission-mode deny --dispatcher "$batch" --detach --request-id tests --prompt-file tests.md
# If both receipts name build-a, collect them together.
taube sessions wait --request-id api --request-id tests --host build-a --dispatcher "$batch" --include-result
```

## Recover a lost receipt

For a single detached job with an explicit request ID, [retry the identical dispatch](parallel-jobs.md#recover-a-lost-receipt) from the same caller home, caller identity and dispatcher. While the receiver retains the registration, a matching retry returns the saved receipt without taking another slot. Changed inputs conflict. For `request_start_uncertain`, inspect the original session before considering a new ID.

- **Check replay support.** Look for `request-replay-v1` and `receiverHomeId`. The first authorized registration can initialize a fresh receiver home. If an older named host warns that replay is unsupported, collect with `sessions wait --request-id`. Replayable automatic and URL-backed jobs require support before forwarding.
- **Recover automatic placement.** Taube saves the selected host before forwarding. A lost connection leaves the route in place. If the original host needs capacity to finish an unstarted attempt, add `--host-wait-ms 30000` to the retry. A different caller home has no shared route.
- **Release an abandoned route.** From the original caller home, run `taube sessions release-route --dispatcher "$batch" --request-id api`. The original receiver must prove pruning or prevent the old attempt from ever starting using `request-route-fence-v1`. Retained registrations, unverifiable leases and changed receiver identities block release. Repeat a lost release request. After success, a new dispatch can select another host.
- **Resolve identity errors.** For `receiver_home_unverified`, restore the original receiver home and initialization history from an intact backup. A copy retains that identity. Operate only one copy. Give an independent replacement a fresh home and use new request IDs.

## Follow a remote session

Use the receipt’s `host` and dispatcher for list, watch, turns, wait, send, follow-ups and stop. The receiver owns the session. Pair the receiving host with the session ID when tracking multiple hosts. The optional `origin.hostname` identifies the sender. An empty scoped list can include `outOfScope.sessions` and `outOfScope.remote`, the subset with recorded sender information. [Check scope](cli.md#read-sessions-by-caller) before widening the search.

```sh
taube sessions watch --host build-a --dispatcher "$batch" --id ID
```

Watch each host separately. Continuous watch reports setup and delivery changes. Optional `lastActivityAt` and cumulative `contextWindow.cost` describe the run. Missing observations mean unknown. Activity alone never wakes `--once`. With [`wait --any`](cli.md#wait-and-collect-results), track remaining selectors in `pendingRequests` when available. Older receivers may omit it.

### Answer a remote question

Check `callerTools` for `ask_caller`. Wait for a question separately from collecting the result. If the run finishes, skip straight to collection. For a pending text question with an attachment, substitute the returned question and attachment IDs. Send only approved files.

```sh
taube sessions wait ID --host build-a --dispatcher "$batch" --until-question
taube sessions questions ID --host build-a --dispatcher "$batch"
taube sessions attachment ID ATT -o downloads --host build-a --dispatcher "$batch"
taube sessions answer ID --question-id QID --text "Use this format" --attach example.txt --host build-a --dispatcher "$batch"
```

Downloads are verified on the caller. Remote answers travel as follow-ups and grant no tool permissions. Repeat the question wait until terminal, then collect with `--include-result`. See [answer forms, deadlines and limits](cli.md#answer-a-callee-question).

### Save the answer locally

For a foreground SSH dispatch, `--result-file PATH` saves the latest turn on the invoking machine. For a detached run or group, collect the answer with `taube sessions wait ID --host NAME --result-file PATH` or `taube sessions wait --group GROUP --host NAME --result-dir DIR`. Detached SSH dispatch rejects result paths because its registration receipt arrives before the answer. Wait resolves relative paths in the caller’s working directory and uses the same filenames and atomic writes as a local wait. The remote session record describes the receiver’s own files.

Taube Monitor follows sessions in its local Taube home. Use `taube sessions wait` or `taube sessions watch` with the receipt’s `--host NAME` to follow a remote session.

## SSH key login

Run `taube hosts connect NAME --copy-key` in a terminal to choose an existing public key under `~/.ssh`, or supply a specific file with `--copy-key PATH.pub`. A fresh password or keyboard-interactive login can also trigger the offer. Confirm the destination and SHA256 fingerprint before answering yes. Press Enter to skip. Without a terminal, supplying a path explicitly authorizes the copy. An existing master can be reused for installation.

Taube passes one public key to `ssh-copy-id -i` and keeps the configured OpenSSH destination, including alias settings for the user, port and jump hosts. It generates no keys and stores no passwords. OpenSSH handles authentication. Only the destination receives the key. Use a regular single-key public file with a simple filename. Certificates, symlinks, shell metacharacters and managed admission routes are unsupported.

Read `keySetup` separately from the connection and agent status. A successful helper exit, even for an already installed key, triggers a fresh batch login without the master. Only a public-key login with evidence for the selected fingerprint gives `verified`. Missing or ambiguous evidence, a locked key or required MFA can result in `unverified` with `key_login_unverified`. The open connection stays usable. `skipped` means no copy was requested or confirmed. A failed helper or invalid key gives `failed`. For `copy_id_unavailable`, use the named public key and ask the destination administrator to add it to your account, then verify a fresh login. An explicitly requested copy failure exits 1.

## SSH agent status

To reuse a passphrase-protected key after a connection drops, run `taube hosts connect NAME --add-key`. Taube asks OpenSSH to add the authentication key to the agent selected by `IdentityAgent`. No agent forwarding is required. On ordinary SSH connections, an explicit `AddKeysToAgent` policy and lifetime take precedence, including an explicit refusal. With no policy and a reachable agent, omitting `--add-key` can trigger a terminal prompt on a new connection. Press Enter to decline. The flag itself requests retention without that prompt.

With `--json`, read `keyAgent.status` separately from the connection result.

| Status | Meaning |
| --- | --- |
| `ready` | The agent listed the public key that authenticated this new connection. |
| `unknown` | Taube could not verify the identity. This includes reused masters, proxy routes, password logins and managed connections without authentication evidence. |
| `unavailable` | Check the local agent and the effective socket. |
| `skipped` | Taube left key retention to your SSH configuration. |

If adding the key fails, `keyAgent.errorCode` reports `key_add_failed`. The open connection remains usable. To request key retention when the master is already open, run `taube hosts disconnect NAME` and then `taube hosts connect NAME --add-key`.

A key can expire while a connection stays open, and disconnecting leaves the agent's lifetime unchanged. A retained key alone does not authorize automatic placement. Explicit `--host NAME` remains available.
