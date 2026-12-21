# Remote hosts

> **Experimental** — Remote-host flags, JSON fields and configuration keys may change without a major version. For unattended use, authenticate with an SSH key loaded into an agent. For interactive authentication, run `taube hosts connect NAME` in a terminal.

Configure a destination under `hosts.NAME` with `taube config set hosts.build-a '{"ssh":"pi5","description":"Linux build","labels":["linux"],"maxSessions":4,"command":["taube"]}'`.
Only `ssh` is required. Names accept 1–64 ASCII letters, digits, underscores and hyphens, beginning with a letter or digit. Taube reserves `local` and `auto`. The legacy command defaults to `["taube"]`. Omit `command` to let a host check choose a managed or login-PATH launcher. An explicit `["taube"]` uses the ordinary SSH batch lookup for `taube`, then supplies the checked PATH to it.

Taube passes the destination to OpenSSH unchanged. Ordinary probes, dispatches and session commands run in batch mode and cannot prompt for authentication or host key confirmation. A `Host` alias in `~/.ssh/config` can set User, Port, IdentityFile and ProxyJump. Trust the host key for **each jump host**. An authentication denial produces `auth_required`, and an unknown host key produces `host_key_unknown`.

For a key with a passphrase, a password-only host or a new host key, run `taube hosts connect NAME` in a terminal. OpenSSH asks for what it needs once, even when your SSH config sets `BatchMode yes`, and opens a master connection on Taube's control socket. Probes, dispatches and `sessions` commands reuse it in batch mode until it has been idle for `--persist`: `8h` by default, any nonzero OpenSSH time such as `30m` or `1d`, or `forever` for no idle limit. The connection sends keepalives every 30 seconds and closes after about 90 seconds without an answer. It does not survive a reboot, a suspended machine or a lost network; run `connect` again then. `taube hosts disconnect NAME` lets running commands finish and then closes the connection; `--force` closes it at once. With `--json`, both return `host` and `status`. Connect reports `connected` or `already_connected` and includes `persist` and the result of `hosts check`. Use `--no-check` to skip discovery and return `check: null`. A failed check leaves the SSH connection open. Disconnect reports `disconnected` or `not_connected`.

Run `taube hosts check NAME` to verify the launcher and login PATH. A managed destination uses its approved SSH master on a supported runtime. Legacy destinations use ordinary batch SSH. Unsupported runtimes return `admission_unsupported` for master-bound checks. A validated check stores a private launch plan. Changing the host configuration or failing a recheck makes Taube revalidate before reusing the environment. If automatic recovery cannot establish read-only inspection, run an explicit check. If a checked action depended on a master that was lost, reconnect explicitly first.

An operation using an explicitly connected master is bound to that connection. If sshd refuses the channel, Taube reports `ssh_channel_refused` and the existing channels can keep running. A full connection can cause this refusal. Free a channel, use `--detach` to release dispatch channels sooner, batch waits, or ask the host administrator to review `MaxSessions`. If the bound connection is lost or replaced, Taube reports `connection_lost`. When a transport failure leaves the remote outcome uncertain, check the session record before submitting the job again.

If the default launcher is missing, a terminal check shows the exact npm command and asks for consent. Use `--install` to consent in scripts or `--no-install` to suppress the prompt. Connect accepts the same flags when it runs a check. Setup uses Node 22.13+ and npm on the checked login PATH. Taube keeps exact-version installations under `~/.taube/cli` so running sessions can keep loading their original files. Disk use can grow with each new version.

Every remote entry reports its connection: `open` for an explicitly approved live master, `none` without one, or null with a `connectionErrorCode` such as `multiplexing_unsupported` when the local check cannot decide. `local` is always null. A short-lived master from an ordinary probe keeps the state at `none`, and `open` only means the socket accepts requests, so a host without Taube can be `open`. The check runs on every call and ignores the status cache.

`taube hosts --passive` lists all hosts from local control checks and eligible cached observations alone; it runs no remote command and writes nothing. `taube hosts --connected` implies that mode and keeps only remotes with an approved live master. A row without an eligible observation reports `probeStatus: "not_probed"` and null status, version and error fields. The text listing prints one line per host, for example `build-a  open  taube 0.8.0  codex ok, claude login  slots 0/∞`.

Run `taube hosts --json` for local and configured hosts. Each entry reports reachability, host protocol compatibility, cached adapter authentication, load per core, free memory and disk, repositories, and global and per-target capacity. Probes run in parallel with a three-second deadline. Results are cached for five seconds. A null slot limit means unlimited. Use `targetPools[TARGET]` to find the corresponding entry in `targetSlots`. On the receiver, `taube host-info --json` returns the protocol version and status. A missing auth observation gives `authenticated: null`.

The receiver reports whether it can launch each ACP adapter in its inspection directory. `available` is true for `installed`, `npx` and `uvx`, and false for `install-required`. The compact adapter entry gives `availability`, `launcherSource` and `installedOnlyEligible`. See [Surface discovery](discovery-notes.md) for the corresponding launcher sources. Receiver inspection is read-only. The caller caches the host list separately.

Older protocol 1 receivers can send only `id`, `available` and `authenticated`. Taube preserves those values for display. Missing or inconsistent launcher details prevent automatic selection, even with a legacy login flag of true. A legacy false can mean the check never ran. You can still select a compatible host by name.

```sh
taube dispatch codex --host auto --host-label linux --host-wait-ms 5000 \
  --repo git@example.org:team/project.git --ref main --prompt-file task.md --detach
taube sessions wait ID --host build-a --include-result
taube sessions watch --host build-a --id ID
taube surfaces --host build-a
```

Before using `--host auto`, open a connection with `taube hosts connect NAME` or opt in to fresh connections with `taube config set hostPolicies.NAME.autoConnect true`. This includes hosts that use unattended keys. Agent keys alone do not authorize a connection. With a setup profile, choose a named host.

If placement fails, read each host’s reason and suggested fix. With `--output json`, look for `errorCode: "no_eligible_host"` and the `hosts` array. For example, `connection_required` means you need to connect or approve the host. During a placement wait Taube skips hosts with a rejected SSH login, a host key error or a missing Taube installation after the first failure. Other placement probes run at most once per second per host.

Omit `--host` for local execution. Choose a fixed host by name or use `auto` to select a reachable, compatible host with an available adapter and a checked `authState` of `authenticated` or `not_required`. Refresh a login with `taube auth check TARGET --host NAME` or run `taube hosts check NAME` to check all installed adapters. Inconclusive, failed and missing checks exclude the adapter. A successful dispatch turn also records a positive observation. `--host-label` and `--host-wait-ms` require `--host auto`. Without a label, `auto` also considers the local host. Every repeated label must match. Placement reserves capacity in both global and target pools, ranks unlimited capacity first, then free slots, free memory and host name. The placement wait defaults to `0`, so a full pool fails immediately unless you set `--host-wait-ms`. The receiver enforces its own queue. If both global limits are set, they must agree.

Remote dispatch requires an effective permission mode of `deny`. This also applies to `--host auto` when it picks the local host. If your configured default is `caller`, pass `--permission-mode deny`. The invoking host supplies dispatch defaults. The adapter resolves model and mode in its execution directory.

For a fetched checkout, Taube uses the host adapter by default. When it skips the checkout’s `.acpxrc.json`, the receipt includes `project_launcher_ignored` in `worktree.notes` and stderr names `--allow-project-launcher`. Pass that flag only after reviewing the adapter command in the selected ref. It can run with the receiving account’s privileges even under `--permission-mode deny`. The session records a selected project launcher as `worktree-override`.

Upgrade both CLIs before using this feature. A 0.7 receiver rejects the launcher policy for `--repo`. Dispatch in a local `--cwd` or `--worktree` keeps its existing behavior. Launcher approval does not make an untrusted repository safe. Use an isolated account for untrusted code.

For a commit that exists only on the caller, use [local transfer](cli.md#transfer-an-unpushed-commit) with a named host. To install dependencies in a fresh worktree, choose an approved [setup profile](cli.md#worktree-setup-profiles). See [repository inventory](cli.md#repository-inventory) to inspect receiver storage and preview cleanup.

When you pass `--repo URL --ref REF`, each run gets a worktree from the receiver's bare repository for the URL. When the run completes, Taube pushes its branch. Pass only committed, fetchable refs. Configure Git credentials on the receiver for fetch and push. Taube checks push access with a dry run before launching the agent. If the final push fails, the command exits unsuccessfully and the session retains its original outcome. Check the [delivery record](cli.md#repository-results) and retry with `taube sessions push ID --host NAME`. `--repo` and `--ref` go together and replace `--cwd` and `--worktree`. Without them, Taube creates no worktree from a URL and pushes nothing. The receiver then resolves `--cwd` and `--worktree` on its own file system. A run with neither `--cwd` nor `--worktree` starts in the SSH login directory, usually the remote home. `--worktree` without `--cwd` starts the run in a new worktree of the repository in that directory.

Automatic placement requires a positional target. Taube rejects `--host auto` with repeated `--target` specifications before checking hosts, including when Taube generates the group name. A group runs all members on one named host: `--detach --group NAME --target A --target B --host HOST`. To spread several jobs over hosts, start each job as its own dispatch with a positional target, `--host auto` and a distinct `--request-id`. Create a fresh dispatcher ID for each batch and pass it with `--dispatcher` to every command of that batch, so the wait finds the jobs when Taube cannot detect the calling conversation. Request IDs are unique per dispatcher: a reused dispatcher ID rejects the new launches as duplicates, and its wait returns the earlier batch's jobs. Keep the `host` of each receipt and wait once per host:

```sh
batch="batch-$(date +%Y%m%d-%H%M%S)-$$"
taube dispatch codex --host auto --repo URL --ref main --dispatcher "$batch" --detach --request-id api --prompt-file api.md
taube dispatch claude --host auto --repo URL --ref main --dispatcher "$batch" --detach --request-id tests --prompt-file tests.md
# Both receipts named build-a; wait separately for jobs on other hosts.
taube sessions wait --request-id api --request-id tests --host build-a --dispatcher "$batch" --include-result
```

Use the host from the receipt for subsequent `sessions` commands, including send, stop, turns, wait and permission handling. The receiver owns the records. The session key is `(host ?? "local", id)`. Turn snapshots and deltas carry the host, as does the queue pool. Run a separate watch for each host.

A replay-capable receiver reports `request-replay-v1` and an opaque `receiverHomeId`. Inspection uses a read-only identity probe. A first authorized replay registration can initialize a fresh home on its selected receiver, including a home that already has configuration or authentication material. Ordinary named detached jobs can still dispatch to a confirmed protocol-1 receiver that lacks replay support. Taube reports that limitation and keeps the request ID available for `sessions wait --request-id`. An automatic or URL-backed replayable dispatch requires the capability before forwarding.

Automatic placement remembers the selected receiver in the caller's Taube home before forwarding. Retry with the same caller home, dispatcher and request ID. The route survives a failed connection and does not reserve a slot indefinitely. Replaying a receipt consumes no new slot. If an incomplete attempt needs capacity again and the original receiver is full, repeat the same dispatch with `--host-wait-ms 30000` to wait on that receiver. An unavailable original receiver leaves the route in place. Independent caller homes have no shared placement record. Use the original named receiver and matching scope for cross-home recovery, or carry over a trusted copy of the caller's routing state.

To deliberately abandon an uncertain route, run `taube sessions release-route --dispatcher "$batch" --request-id api` from the caller home that selected it. The original receiver must prove the registration was pruned or durably fence the route generation before it can ever register or start. An active or retained registration, an unverifiable lease, or a changed receiver home keeps the route in place. If the release response is lost, repeat the release command. A new dispatch can select a receiver after the release succeeds. Receivers that advertise `request-route-fence-v1` support this release procedure for newly negotiated routes.

When Taube reports `receiver_home_unverified`, restore the receiver's verified identity and initialization history from an intact backup of that same home, or reconcile the original home before retrying. Copying a home preserves its identity. Operate only one copy as that receiver. Taube cannot detect independent copies or establish continuity after all identity evidence is lost. For an independent replacement, configure a new home and submit new jobs under new request IDs.

For a foreground SSH dispatch, `--result-file PATH` saves the latest turn on the invoking machine. For a detached run or group, collect the answer with `taube sessions wait ID --host NAME --result-file PATH` or `taube sessions wait --group GROUP --host NAME --result-dir DIR`. Detached SSH dispatch rejects result paths because its registration receipt arrives before the answer. Wait resolves relative paths in the caller’s working directory and uses the same filenames and atomic writes as a local wait. The remote session record describes the receiver’s own files.

Taube Monitor follows sessions in its local Taube home. Use `taube sessions wait` or `taube sessions watch` with the receipt’s `--host NAME` to follow a remote session.

[CLI reference](cli.md) · [Installation](installation.md#install-on-a-remote-host)


## SSH key login

Run `taube hosts connect NAME --copy-key` in a terminal to choose an existing public key under `~/.ssh`, or supply a specific file with `--copy-key PATH.pub`. A fresh password or keyboard-interactive login can also trigger the offer. Confirm the destination and SHA256 fingerprint before answering yes. Press Enter to skip. Without a terminal, supplying a path explicitly authorizes the copy. An existing master can be reused for installation.

Taube passes one public key to `ssh-copy-id -i` and keeps the configured OpenSSH destination, including alias settings for the user, port and jump hosts. It generates no keys and stores no passwords. OpenSSH handles authentication. Only the destination receives the key. Use a regular single-key public file with a simple filename. Certificates, symlinks, shell metacharacters and managed admission routes are unsupported.

Read `keySetup` separately from the connection and agent status. A successful helper exit, even for an already installed key, triggers a fresh batch login without the master. Only a public-key login with evidence for the selected fingerprint gives `verified`. Missing or ambiguous evidence, a locked key or required MFA can result in `unverified` with `key_login_unverified`. The open connection stays usable. `skipped` means no copy was requested or confirmed. A failed helper or invalid key gives `failed`. For `copy_id_unavailable`, use the named public key and ask the destination administrator to add it to your account, then verify a fresh login. An explicitly requested copy failure exits 1.

## SSH agent status

To reuse a passphrase-protected key after a connection drops, run `taube hosts connect NAME --add-key`. Taube asks OpenSSH to add the authentication key to the agent selected by `IdentityAgent`. No agent forwarding is required. If the SSH configuration sets `AddKeysToAgent`, its policy and lifetime apply. Otherwise a terminal prompt lets you opt in for a new connection. Press Enter to decline. Without a terminal, omit `--add-key` to leave the choice entirely to your SSH configuration.

With `--json`, read `keyAgent.status` separately from the connection result.

| Status | Meaning |
| --- | --- |
| `ready` | The agent listed the public key that authenticated this new connection. |
| `unknown` | Taube could not verify the identity. This includes reused masters, proxy routes, password logins and managed connections without authentication evidence. |
| `unavailable` | Check the local agent and the effective socket. |
| `skipped` | Taube left key retention to your SSH configuration. |

If adding the key fails, `keyAgent.errorCode` reports `key_add_failed`. The open connection remains usable. To request key retention when the master is already open, run `taube hosts disconnect NAME` and then `taube hosts connect NAME --add-key`.

A key can expire while a connection stays open, and disconnecting leaves the agent's lifetime unchanged. A retained key alone does not authorize automatic placement. Explicit `--host NAME` remains available.
