# Remote hosts

> **Experimental** — Remote-host flags, JSON fields and configuration keys may change without a major version. For unattended use, authenticate with an SSH key loaded into an agent. For interactive authentication, run `taube hosts connect NAME` in a terminal.

Configure a destination under `hosts.NAME` with `taube config set hosts.build-a '{"ssh":"pi5","description":"Linux build","labels":["linux"],"maxSessions":4,"command":["taube"]}'`.
Only `ssh` is required. Names accept 1–64 ASCII letters, digits, underscores and hyphens, beginning with a letter or digit. Taube reserves `local` and `auto`. The legacy command defaults to `["taube"]`. Omit `command` to let a host check choose a managed or login-PATH launcher. An explicit `["taube"]` uses the ordinary SSH batch lookup for `taube`, then supplies the checked PATH to it.

Taube passes the destination to OpenSSH unchanged. Ordinary probes, dispatches and session commands run in batch mode and cannot prompt for authentication or host key confirmation. A `Host` alias in `~/.ssh/config` can set User, Port, IdentityFile and ProxyJump. Trust the host key for **each jump host**. An authentication denial produces `auth_required`, and an unknown host key produces `host_key_unknown`.

For a key with a passphrase, a password-only host or a new host key, run `taube hosts connect NAME` in a terminal. OpenSSH asks for what it needs once, even when your SSH config sets `BatchMode yes`, and opens a master connection on Taube's control socket. Probes, dispatches and `sessions` commands reuse it in batch mode until it has been idle for `--persist`: `8h` by default, any nonzero OpenSSH time such as `30m` or `1d`, or `forever` for no idle limit. The connection sends keepalives every 30 seconds and closes after about 90 seconds without an answer. It does not survive a reboot, a suspended machine or a lost network; run `connect` again then. `taube hosts disconnect NAME` lets running commands finish and then closes the connection; `--force` closes it at once. With `--json`, both return `host` and `status`. Connect reports `connected` or `already_connected` and includes `persist` and the result of `hosts check`. Use `--no-check` to skip discovery and return `check: null`. A failed check leaves the SSH connection open. Disconnect reports `disconnected` or `not_connected`.

Use `taube hosts connect NAME --add-key` to let OpenSSH add an identity during authentication with the effective agent. In a terminal, Taube offers this once with a default of no if it can reach the agent and determine that `AddKeysToAgent` is unset. SSH config controls its own retention policy, lifetime, agent and identity selection. `--persist forever` controls the master connection's idle timeout only. On Linux and WSL, keychain can manage an agent. On macOS, `UseKeychain` stores SSH key passphrases in Keychain. On Windows, OpenSSH provides an Authentication Agent service. [keychain manual](https://man.archlinux.org/man/keychain.1), [Apple OpenSSH documentation](https://developer.apple.com/library/archive/technotes/tn2449/_index.html), [Windows OpenSSH key management](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_keymanagement).

The regular and Linux qualification builds use the same consent and readiness rules. The qualification build authenticates once in the supervised OpenSSH master. Taube matches private authentication records to the SSH process verified on the published control socket. Generation-bound commands still require the approved live master.

Only `keyAgent.status: "ready"` confirms the agent holds the identity observed authenticating to that host. Agent readiness does not grant automatic placement authority. An existing master can return `unknown` because reusing it performs no fresh authentication. To retry retention, disconnect and reconnect with `--add-key`. The [connect result reference](cli.md#remote-hosts) describes the JSON fields and exit codes.

Run `taube hosts check NAME` to verify the launcher and login PATH. A managed destination uses its approved SSH master on a supported runtime. Legacy destinations use ordinary batch SSH. Unsupported runtimes return `admission_unsupported` for master-bound checks. A validated check stores a private launch plan. Changing the host configuration or failing a recheck makes Taube revalidate before reusing the environment. If automatic recovery cannot establish read-only inspection, run an explicit check. If a checked action depended on a master that was lost, reconnect explicitly first.

An operation using an explicitly connected master is bound to that connection. If sshd refuses the channel, Taube reports `ssh_channel_refused` and the existing channels can keep running. A full connection can cause this refusal. Free a channel, use `--detach` to release dispatch channels sooner, batch waits, or ask the host administrator to review `MaxSessions`. If the bound connection is lost or replaced, Taube reports `connection_lost`. When a transport failure leaves the remote outcome uncertain, check the session record before submitting the job again.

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

Omit `--host` for local execution. Choose a fixed host by name or use `auto` to select a reachable, compatible host with an available adapter whose cached `authenticated` value is `true`. This legacy field records prior observations. Without authoritative evidence, it establishes neither current login nor confirmed logout. Placement can pick a host whose login has expired. On a new host, run `taube auth check TARGET` there. Only an `authenticated` or `not_required` result sets `true`. If the check returns `unknown` (`authenticated: null`), finish one successful dispatch with `--host NAME` first; a completed turn sets the flag. `--host-label` and `--host-wait-ms` require `--host auto`. Without a label, `auto` also considers the local host. Every repeated label must match. Placement reserves capacity in both global and target pools, ranks unlimited capacity first, then free slots, free memory and host name. The placement wait defaults to `0`, so a full pool fails immediately unless you set `--host-wait-ms`. The receiver enforces its own queue. If both global limits are set, they must agree.

Remote dispatch requires an effective permission mode of `deny`. This also applies to `--host auto` when it picks the local host. If your configured default is `caller`, pass `--permission-mode deny`. The invoking host supplies dispatch defaults. The adapter resolves model and mode in its execution directory.

When you pass `--repo URL --ref REF`, each run gets a worktree from the receiver's bare repository for the URL. When the run completes, Taube pushes its branch. Pass only committed, fetchable refs. Configure Git credentials on the receiver for fetch and push. A rejected push fails the run. `--repo` and `--ref` go together and replace `--cwd` and `--worktree`. Without them, Taube creates no worktree from a URL and pushes nothing. The receiver then resolves `--cwd` and `--worktree` on its own file system. A run with neither `--cwd` nor `--worktree` starts in the SSH login directory, usually the remote home. `--worktree` without `--cwd` starts the run in a new worktree of the repository in that directory.

Automatic placement requires a positional target. Taube rejects `--host auto` with repeated `--target` specifications before checking hosts, including when Taube generates the group name. A group runs all members on one named host: `--detach --group NAME --target A --target B --host HOST`. To spread several jobs over hosts, start each job as its own dispatch with a positional target, `--host auto` and a distinct `--request-id`. Create a fresh dispatcher ID for each batch and pass it with `--dispatcher` to every command of that batch, so the wait finds the jobs when Taube cannot detect the calling conversation. Request IDs are unique per dispatcher: a reused dispatcher ID rejects the new launches as duplicates, and its wait returns the earlier batch's jobs. Keep the `host` of each receipt and wait once per host:

```sh
batch="batch-$(date +%Y%m%d-%H%M%S)-$$"
taube dispatch codex --host auto --repo URL --ref main --dispatcher "$batch" --detach --request-id api --prompt-file api.md
taube dispatch claude --host auto --repo URL --ref main --dispatcher "$batch" --detach --request-id tests --prompt-file tests.md
# Both receipts named build-a; wait separately for jobs on other hosts.
taube sessions wait --request-id api --request-id tests --host build-a --dispatcher "$batch" --include-result
```

Use the host from the receipt for subsequent `sessions` commands, including send, stop, turns, wait and permission handling. The receiver owns the records. The session key is `(host ?? "local", id)`. Turn snapshots and deltas carry the host, as does the queue pool. Run a separate watch for each host.

For a foreground SSH dispatch, `--result-file PATH` saves the latest turn on the invoking machine. For a detached run or group, collect the answer with `taube sessions wait ID --host NAME --result-file PATH` or `taube sessions wait --group GROUP --host NAME --result-dir DIR`. Detached SSH dispatch rejects result paths because its registration receipt arrives before the answer. Wait resolves relative paths in the caller’s working directory and uses the same filenames and atomic writes as a local wait. The remote session record describes the receiver’s own files.

Taube Monitor follows sessions in its local Taube home. Use `taube sessions wait` or `taube sessions watch` with the receipt’s `--host NAME` to follow a remote session.

[CLI reference](cli.md) · [Installation](installation.md#install-on-a-remote-host)
