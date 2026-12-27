# Remote hosts

> **Experimental** — Remote-host flags, JSON fields and configuration keys may change without a major version. For unattended use, authenticate with an SSH key loaded into an agent. For interactive authentication, run `taube hosts connect NAME` in a terminal.

Run an agent on another machine that you reach over SSH. You keep working on the **caller**, the machine where you type `taube`. The agent runs on the **receiver**, the SSH host. The receiver keeps the session.

Before you send a job to another machine:

- Dispatch remotely only when someone explicitly asked for it. Finding a host doesn't authorize a job on it.
- Confirm the destination and what may leave the caller. That includes prompts, attachments and Git history.
- If a connection needs a password, a passphrase or a host key confirmation, have the user connect in their own terminal.

The dispatch examples assume a [detected caller](cli.md#identify-the-calling-conversation). In a plain shell, add `--caller-harness shell --caller-session-id SHELL_ID`. Use the same shell session ID on dispatch, replay and route release.

## Connect and check a host

Look at what is there first. `taube hosts --passive --json` shows the configured hosts and what your local runtime can do.

The examples use ordinary OpenSSH and the alias `pi5` from `~/.ssh/config`. Set User, Port, IdentityFile and ProxyJump there. If your runtime reports `generationBoundSessions` as enabled, read [managed connections](#bind-a-command-to-an-open-connection) first.

Pick an unused name and run these commands in a terminal. The first saves the host, the second connects and the third checks Taube on the other side.

```sh
taube config set hosts.build-a '{"ssh":"pi5","description":"Linux build","labels":["linux"]}'
taube hosts connect build-a --no-check
taube hosts check build-a --no-install --skip-auth --json
```

Only `ssh` is required. A name has 1–64 ASCII letters, digits, underscores and hyphens and starts with a letter or digit. Taube reserves `local` and `auto`.

Leave out `command` to use the managed installation or the `taube` on the login PATH. An explicit `["taube"]` uses the ordinary SSH batch lookup for the launcher.

`hosts connect` opens or reuses a shared SSH connection (an SSH master) and normally runs the check too. The example passes `--no-check` to keep the two steps apart. Key prompts can appear either way. In JSON, read `check` separately from `status`: a failed check can leave the connection open. If connect reports `admission_unsupported`, run the explicit check above.

On Windows, `hosts connect` can't open a shared connection and reports `multiplexing_unsupported`.

All other ordinary SSH commands run in batch mode, so SSH can't ask you for a password or a host key. If one fails, read the [errorCode and the suggested fix](cli.md#remote-hosts).

- For `auth_required` or `host_key_unknown`, connect in a terminal and verify the host key of each hop.
- For `host_key_changed` or `host_key_verification_failed`, stop and verify the fingerprint independently.

### What the check covers

**Launcher.** The check finds `taube` on the receiver, verifies its login PATH and saves a private launch plan. After a configuration change or a failed recheck, check again.

If Taube is missing (`taube_missing`), run `taube hosts check build-a --skip-auth` in a terminal. Taube shows the destination, the exact local CLI version, the directory and the npm command, then asks. Enter declines. `--no-install` suppresses the question. If that installation is already approved, `taube hosts check build-a --install --skip-auth` installs without asking. Installation needs Node 22.13+ and npm on the login PATH. Old versions stay under `~/.taube/cli` for running sessions.

**Adapter login.** Without `--skip-auth`, a successful check also tests the login of the eligible installed adapters. To refresh just one, run `taube auth check codex --host build-a`. The result is saved on the receiver.

- For `adapter_auth_required`, sign in on the receiver and check again.
- For `auth_check_failed`, fix the probe and retry.
- An adapter whose check failed, is unknown or is missing can't be chosen by automatic placement. A successful dispatch turn also counts as a positive check.

**Keys.** [Installing a public key](#ssh-key-login) on the destination and [keeping a key in your agent](#ssh-agent-status) are two separate choices. Neither allows automatic placement to open connections later.

### Keep or close the connection

A connection closes after eight idle hours. For a new connection, `--persist 30m` sets another limit and `--persist forever` removes it. Keepalives run every 30 seconds. After about 90 seconds without a reply, reconnect.

`taube hosts disconnect build-a` lets active commands finish. Add `--force` to close at once.

## Inspect hosts and adapters

| Goal | Command and effect |
| --- | --- |
| See only local targets | `taube surfaces --host local` skips host discovery. |
| Find configured hosts | `taube surfaces` keeps `targets[]` local and lists hosts in `hosts[]`. It probes only open approved connections and hosts approved for fresh connections. Skipped and failed probes have null targets. |
| Probe explicitly | `taube surfaces --host build-a --full` queries one receiver. Use `taube surfaces --all-hosts` only to probe every configured destination. |
| Check connections locally | `taube hosts --passive --json` checks local control sockets and can reuse cached local status. It runs no remote command, so remote status stays unprobed. It can sanitize or invalidate the local cache. `taube hosts --connected` shows only approved open remotes. |
| Check capacity | `taube hosts --json` probes local and configured hosts in parallel with a three-second deadline. It reuses eligible results for up to five seconds. Look at protocol compatibility, load, free memory and disk, and global and target slots. |

Some values need care when you read them:

- `connection` is checked on each call. An `open` master can exist on a host without Taube. A temporary probe leaves `none`. If the connection of a remote is null, look at `connectionErrorCode`.
- A passive row without an eligible observation reports `probeStatus: "not_probed"`.
- To see the slots of a target, run `taube host-info --json` on the receiver and look up `targetPools[TARGET]` in `targetSlots`. A null limit means unlimited.
- An adapter can be available on demand through `npx` or `uvx`. If a job needs an existing launcher, check `installedOnlyEligible`.
- Older receivers report only a boolean login flag. That isn't enough for automatic selection.

### Bind a command to an open connection

You can skip this section with ordinary OpenSSH. It applies when `taube hosts --passive --json` reports `capabilities.generationBoundSessions: true`. Such a runtime uses **managed connections**, and you can tie a command to one exact connection.

A managed connection ignores SSH config files, so `hosts connect` needs an explicit destination such as `ssh://user@build.example.org`. Use it for host checks and existing sessions. A fresh dispatch to a managed destination fails with `admission_unsupported`. The dispatch examples below assume ordinary OpenSSH.

For a managed host named `build-b`, run `taube hosts connect build-b --no-install --skip-auth` in a terminal. Read `masterGeneration` from its approved open row in `taube hosts --connected --json`. Put that value in place of `GENERATION` to require exactly that connection.

```sh
taube sessions list --host build-b --connected-only --master-generation GENERATION
```

To bind a launcher check, add the same `--connected-only --master-generation GENERATION` pair to `taube hosts check build-b --no-install --skip-auth`.

| Code | What to do |
| --- | --- |
| `admission_unsupported` | This runtime can't bind commands. If you need binding, use a supported runtime. |
| `connection_lost` | Reconnect and verify the new generation. Inspect any uncertain job before you retry. |
| `ssh_channel_refused` | Other channels can still be active. Free one, batch waits, use detached dispatches or ask the SSH administrator about `MaxSessions`. |

## Choose a host

Without `--host`, a job runs locally. `--host build-a` picks that machine. `--host auto` lets Taube pick one.

For `--host auto`, connect to each approved candidate first. Taube then considers it for as long as the connection is open. To let Taube open connections by itself later, you need separate permission. Then run `taube config set hostPolicies.build-a.autoConnect true`. Revoke it with `taube config unset hostPolicies.build-a.autoConnect`, and disconnect separately to close an open master.

Every remote dispatch needs an effective `--permission-mode deny`, even when automatic placement picks the local machine. The defaults come from the caller. Use `--no-allow` to clear configured allowances. Use `--installed-only` to prevent adapter downloads, because an installation needs its own consent. The adapter resolves the model and [session mode](permissions.md#session-mode-and-permission-mode) in its execution directory.

`deny` answers the permission requests of the agent. It isn't a sandbox.

```sh
taube dispatch codex --host auto --host-label linux --host-wait-ms 5000 \
  --permission-mode deny --detach --request-id review --prompt-file task.md
```

Give one positional target for automatic placement. Repeat `--host-label` to require every label. Without labels, the local machine is a candidate too. Give single values such as `--host`, `--host-wait-ms`, `--repo` and `--ref` only once.

A host qualifies when all of this is true:

- Taube can inspect it and the versions are compatible.
- The target has an available launcher.
- The last login check succeeded: `authenticated: true`, `checkStatus: "ok"` and `authState` of `authenticated` or `not_required`.
- There is space in the global and the target slot pool.

If both sides configure a global limit, the limits must agree. Among the qualified hosts, unlimited capacity ranks first, then free slots, free memory and host name. The receiver enforces its own queue.

If nothing qualifies, the dispatch fails with `No eligible host.` Add `--output json` to get `no_eligible_host` with a [reason and fix](troubleshooting.md#a-remote-host-fails) for each host under `hosts`. Read them before you act. For `connection_required`, connect explicitly. For `no_free_slot`, raise `--host-wait-ms` from its default of zero. Waiting doesn't help with a denied login, a host key error or a missing Taube installation.

## Choose a checkout

A remote agent works on files on the receiver. You have three ways to give it a checkout:

| You want to | Use |
| --- | --- |
| Work in a directory that is already on the receiver | `--cwd DIR`, with `--worktree` to isolate the edits |
| Fetch from a Git server and publish the result there as a branch | `--repo URL --ref REF`, see [Deliver a branch](#deliver-a-branch) |
| Send a commit you haven't pushed, and fetch the result back | `--repo-local DIR`, see [Send an unpushed commit](#send-an-unpushed-commit) |

**Existing directory.** The receiver resolves `--cwd` on its own filesystem, normally starting in the SSH login directory. `--worktree` starts from the HEAD of that checkout, or from `--worktree-base REF`. Uncommitted files stay behind. A forwarded worktree reports `dirtyAtStart: false` even if that checkout is dirty. See [worktree samples](cli.md#dispatch-in-a-git-worktree).

**Repository transfers.** `--repo` and `--repo-local` create a fresh managed checkout and replace `--cwd` and `--worktree`. Both use the adapter launcher of the host. If Taube skips the `.acpxrc.json` of the checkout, `worktree.notes` contains `project_launcher_ignored`. Pass `--allow-project-launcher` only after you reviewed and approved the adapter command in that ref, because it runs with the privileges of the receiving account. Use an isolated account for untrusted code. If the receiver can't enforce this policy, upgrade both CLIs.

In the examples below, each batch gets a fresh dispatcher. Keep it for retries and collection. Replace `ID` with the `sessionId` of the receipt.

### Deliver a branch

This route always publishes a run branch. Use it only if that is what you want.

The receiver needs its own Git credentials. They are separate from the SSH login of the caller. Set up a credential helper on the receiver. The URL can't contain credentials, and an HTTPS URL can't even contain a username. A path on the receiver works too.

- The exact spelling of the URL identifies the bare cache, so spell it the same way each time.
- Use the final destination. Taube rejects destination rewrites and custom executable filters in managed repositories.
- Git LFS files stay as pointers in managed checkouts.

```sh
batch="review-$(date +%Y%m%d-%H%M%S)-$$"
repo=git@example.org:team/project.git
taube repositories check "$repo" --ref main --host build-a --json
```

Check fetch and push access on the intended receiver before you dispatch. Without `--host build-a`, the command checks the local machine. The check can fill the cache and creates no upstream branch. A successful dry run doesn't guarantee that hooks or branch rules accept the real push. For `repo_config_unsafe`, inspect [Git configuration and cache ownership](cli.md#managed-repository-transfers) before you retry.

```sh
taube dispatch codex --host build-a --repo "$repo" --ref main --dispatcher "$batch" \
  --permission-mode deny --detach --request-id review --prompt-file task.md
taube sessions wait --request-id review --host build-a --dispatcher "$batch" --exact --include-result
```

Taube repeats the access check before it starts the adapter. A completed run pushes its branch, even without new commits. Follow-ups and resumes reuse the branch, and each run pins its own commit. Uncommitted files stay on the receiver.

Check two things at the end: the outcome of the session and `worktree.delivery`. A session can be `completed` while its delivery is `failed`.

If the final push hangs, `taube sessions stop ID --host build-a --dispatcher "$batch"` can interrupt it. Wait again, then check the upstream branch and the [pinned result](cli.md#repository-results).

Once access or a rejection is fixed, you can retry the delivery without restarting the agent. Review the pinned commit and confirm the publication first: a retry can publish a partial result from a failed or interrupted run.

```sh
taube sessions push ID --host build-a --dispatcher "$batch"
```

Older records without a stored destination can resume, but Taube can't infer a push target from the worktree path.

### Send an unpushed commit

The receiver gets the commit and its full history, without an origin. So choose a named host you trust, and give one positional target. Use a complete local clone. The default ref is HEAD.

Only committed work travels. Staged and unstaged changes, untracked and ignored files, stashes, submodule repositories and Git LFS objects stay behind.

```sh
batch="transfer-$(date +%Y%m%d-%H%M%S)-$$"
taube dispatch codex --host build-a --repo-local . --ref HEAD --dispatcher "$batch" \
  --permission-mode deny --detach --request-id patch --prompt-file task.md
taube sessions wait --request-id patch --host build-a --dispatcher "$batch" --exact --include-result
taube sessions fetch ID --host build-a --dispatcher "$batch" --into . --json
```

The last command fetches the result into a local ref. It leaves your branch, index and working files alone. Review the returned `localRef` before you merge it.

- The repository you fetch into must contain the base commit and use the same Git object format.
- If the acknowledgement is lost, repeat the fetch. A conflicting ref stops it.
- If the dispatch receipt is lost, retry with the same commit, caller, dispatcher, request ID and inputs.

### Prepare a fresh worktree

If a new checkout needs a preparation step, such as installing dependencies, define a [setup profile](cli.md#worktree-setup-profiles) on the receiver. This example assumes a trusted project and Make installed outside the checkout. Review the Makefile first. The profile runs project code even under `deny`.

```sh
taube config set setupProfiles.prepare '{"argv":["make","prepare"],"timeoutMs":300000}'
```

After approval, add `--setup prepare` to a new dispatch with `--worktree`, `--repo` or `--repo-local`. It needs a named host. Automatic placement is unavailable. Setup runs once, after the job got its slot and before the adapter starts. Follow-ups keep its record.

If setup fails, look at `setup.status`, `setup.errorCode` and, when available, the private log on the receiver under `~/.taube/setup-logs/SESSION_ID.log`.

### Clean up receiver storage

Transfers leave a bare cache on the receiver. List the caches, then preview the removal of one. Replace `CACHE_ID` with an ID from the list.

```sh
taube repositories list --host build-a --json
taube repositories prune --id CACHE_ID --host build-a --json
```

`repositories list` measures the caches afresh. The host inventory shows only cached measurements. A null size is unknown.

A preview can succeed with `action: "kept"`. Then read the reasons: active sessions of any dispatcher, claims, unverifiable ownership, orphaned worktrees, or refs without matching push or fetch evidence.

Clean up in this order:

1. Resolve open deliveries. Keep the session records that prove them.
2. Preview [session and worktree pruning](cli.md#remove-a-dispatch-worktree) with `taube sessions prune --host build-a --dispatcher "$batch" --older-than 30d`. Pruning by age keeps dirty or advanced worktrees. Applying an explicit `--remove-worktree ID` discards local changes, including untracked files. Add `--discard-commits` only if you also want to discard commits.
3. List the caches and preview again.
4. Once the removal is approved, add `--apply` to the repository prune command. Taube [rechecks one generation](cli.md#removing-one-repository) under lock and leaves upstream refs intact.

## Run a batch

To spread jobs over several hosts, dispatch each one separately with its own request ID. Keep the host of each receipt and wait once per host.

A group can't use automatic placement. It runs together on one named host: `--detach --group NAME --target A --target B --host build-a`.

```sh
batch="batch-$(date +%Y%m%d-%H%M%S)-$$"
taube dispatch codex --host auto --permission-mode deny --dispatcher "$batch" --detach --request-id api --prompt-file api.md
taube dispatch claude --host auto --permission-mode deny --dispatcher "$batch" --detach --request-id tests --prompt-file tests.md
# If both receipts name build-a, collect them together.
taube sessions wait --request-id api --request-id tests --host build-a --dispatcher "$batch" --include-result
```

## Recover a lost receipt

If the connection drops before you see the receipt, [repeat the identical dispatch](parallel-jobs.md#recover-a-lost-receipt). This works for a single detached job with an explicit request ID. Use the same caller home, caller identity and dispatcher. As long as the receiver keeps the registration, you get the saved receipt back and no second slot is taken. Changed inputs conflict. For `request_start_uncertain`, inspect the original session before you consider a new ID.

- **Check replay support.** Look for `request-replay-v1` and `receiverHomeId`. The first authorized registration can initialize a fresh receiver home. If an older named host warns that replay is unsupported, collect with `sessions wait --request-id`. Automatic and URL-backed jobs that can be replayed need this support before Taube forwards them.
- **Recover automatic placement.** Taube saves the selected host before it forwards the job, so a lost connection leaves the route in place. If the original host needs capacity to finish an attempt that hasn't started, add `--host-wait-ms 30000` to the retry. A different caller home doesn't know the route.
- **Release an abandoned route.** From the original caller home, run `taube sessions release-route --dispatcher "$batch" --request-id api`. The original receiver must prove that the session was pruned, or use `request-route-fence-v1` to prevent the old attempt from ever starting. Retained registrations, unverifiable leases and changed receiver identities block the release. If the release request itself is lost, repeat it. After success, a new dispatch can select another host.
- **Resolve identity errors.** For `receiver_home_unverified`, restore the original receiver home and its initialization history from an intact backup. A copy keeps that identity, so run only one copy. Give an independent replacement a fresh home and use new request IDs.

## Follow a remote session

The session lives on the receiver. Pass the `host` and the dispatcher of the receipt to list, watch, turns, wait, send, follow-ups and stop. If you track several hosts, store the host together with the session ID.

The optional `origin.hostname` names the sender. If a scoped list is empty, it can include `outOfScope.sessions` and `outOfScope.remote`. The second counts those with recorded sender information. [Check the scope](cli.md#read-sessions-by-caller) before you widen the search.

```sh
taube sessions watch --host build-a --dispatcher "$batch" --id ID
```

Watch each host separately. A continuous watch also reports setup and delivery changes. The optional `lastActivityAt` and the cumulative `contextWindow.cost` describe the run. If they are missing, the value is unknown. Activity alone never wakes `--once`.

With [`wait --any`](cli.md#wait-and-collect-results), track the remaining selectors in `pendingRequests`. Older receivers may omit it.

[Taube Monitor](https://github.com/lorenzh/taube-monitor) shows local sessions. It also shows connected hosts if `taube hosts --connected --json` reports `capabilities.generationBoundSessions: true`. Without that, follow a remote session with `taube sessions wait` or `taube sessions watch` and the `--host NAME` of the receipt.

### Answer a remote question

A remote agent can ask you something if `callerTools` lists `ask_caller`. Wait for a question separately from collecting the result. If the run finishes first, go straight to the result.

This example answers a text question and downloads an attachment. Replace the question and attachment IDs with the returned ones. Send only approved files.

```sh
taube sessions wait ID --host build-a --dispatcher "$batch" --until-question
taube sessions questions ID --host build-a --dispatcher "$batch"
taube sessions attachment ID ATT -o downloads --host build-a --dispatcher "$batch"
taube sessions answer ID --question-id QID --text "Use this format" --attach example.txt --host build-a --dispatcher "$batch"
```

Taube verifies downloads on the caller. Your answer travels as a follow-up and grants no tool permission. Repeat the question wait until the run ends, then collect with `--include-result`. See [answer forms, deadlines and limits](cli.md#answer-a-callee-question).

### Save the answer locally

| Run | Command |
| --- | --- |
| Foreground dispatch | Add `--result-file PATH` to the dispatch. It saves the latest turn on your machine. |
| Detached run | `taube sessions wait ID --host NAME --result-file PATH` |
| Detached group | `taube sessions wait --group GROUP --host NAME --result-dir DIR` |

A detached SSH dispatch rejects result paths, because its receipt arrives before the answer. The wait resolves relative paths in the working directory of the caller. It uses the same filenames and atomic writes as a local wait. The remote session record describes the files of the receiver.

## SSH key login

With a key on the destination you don't have to type a password for each connection. `taube hosts connect NAME --copy-key` installs one of your existing public keys there. Run it in a terminal and choose a key from `~/.ssh`, or name a file with `--copy-key PATH.pub`. After a fresh password or keyboard-interactive login, Taube can offer this by itself.

Confirm the destination and the SHA256 fingerprint before you answer yes. Enter skips the copy. Without a terminal, an explicit path authorizes the copy. Taube can reuse an open master for the installation.

Taube passes one public key to `ssh-copy-id -i` and keeps your configured OpenSSH destination, including the alias settings for user, port and jump hosts. It generates no keys and stores no passwords. OpenSSH handles the authentication. Only the destination receives the key.

Use a regular public file with a single key and a simple filename. Certificates, symlinks, shell metacharacters and managed admission routes are unsupported.

Read `keySetup` separately from the connection and the agent status. After `ssh-copy-id` succeeds, even for a key that was already there, Taube tests a fresh batch login without the master.

| `keySetup.status` | Meaning |
| --- | --- |
| `verified` | A public-key login worked, with evidence for the selected fingerprint. |
| `unverified` | The evidence is missing or ambiguous, for example because of a locked key or required MFA. The code is `key_login_unverified`. The open connection stays usable. |
| `skipped` | No copy was requested or confirmed. |
| `failed` | The helper failed or the key is invalid. If you explicitly requested the copy, the command exits 1. |

For `copy_id_unavailable`, ask the administrator of the destination to add the named public key to your account. Then verify a fresh login.

## SSH agent status

If your key has a passphrase, an SSH agent can keep it unlocked, so you can reconnect without typing it again. `taube hosts connect NAME --add-key` asks OpenSSH to add the key to the agent selected by `IdentityAgent`. You don't need agent forwarding.

On ordinary SSH connections, an explicit `AddKeysToAgent` policy and its lifetime take precedence, including an explicit refusal. If there is no policy and an agent is reachable, Taube can ask in the terminal on a new connection. Enter declines. With `--add-key`, it doesn't ask.

With `--json`, read `keyAgent.status` separately from the connection result.

| Status | Meaning |
| --- | --- |
| `ready` | The agent listed the public key that authenticated this new connection. |
| `unknown` | Taube could not verify the identity. This includes reused masters, proxy routes, password logins and managed connections without authentication evidence. |
| `unavailable` | Check the local agent and the effective socket. |
| `skipped` | Taube left key retention to your SSH configuration. |

If adding the key fails, `keyAgent.errorCode` reports `key_add_failed`. The open connection stays usable. If the master is already open, run `taube hosts disconnect NAME` and then `taube hosts connect NAME --add-key`.

A key can expire while a connection stays open, and disconnecting doesn't change the lifetime in the agent. A key in the agent alone never authorizes automatic placement. You can still use `--host NAME`.
