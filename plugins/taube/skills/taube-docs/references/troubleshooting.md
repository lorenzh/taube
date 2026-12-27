# Troubleshooting

Search this page for the message you see. Each entry gives the cause and the remedy. Upper-case words such as `ID`, `NAME`, `TARGET` and `N` stand for your values. Taube writes its own errors to stderr with the prefix `taube:`.

If a run failed or was interrupted, read its saved `error` and `failure.code` in `taube sessions list`, `taube sessions wait` or `taube sessions watch`. To see what the adapter itself prints, set `TAUBE_DEBUG=1` during a foreground dispatch or an auth check.

## The command or flag is unknown

**Message:** `taube: Unknown option '--FLAG'`

**Cause:** Your local `taube` is older than the guide or the plugin that uses the flag. A development symlink can also point to a different release.

**Remedy:** Run `command -v taube` and `taube --version` to see which CLI you have, and `taube --help` to see what it can do. If the feature is missing, check `npx --yes @losoft/taube@latest --help`. Then use that invocation or update the install. See [Installation](installation.md).

## An option appears twice

**Message:** `Use --model only once.`, or the same with another flag

**Cause:** A flag that takes one value was repeated, even if both values match.

**Remedy:** Look for the duplicate in wrappers and scripts and supply one value. For values you always want, set [model, effort and session mode defaults](configuration.md#configure-dispatch-defaults) per target.

These options accept several entries, so you can repeat them:

- On dispatch: `--target`, `--allow`, `--host-label`, `--mcp-server` and `--require-caller-tool`
- On wait: `--alias` and `--request-id`
- On answers: `--attach`
- On workflows: `--input` and `--set`, once per key

## Caller errors

Taube records which conversation started a job. If it can't tell, `dispatch`, `sessions resume` and `sessions continue` exit with code 1 before they register a session. With `--output json`, the result includes the code as `errorCode`. `workflow run` reports the same message under `problems`, without the code, and exits 2.

Run `taube surfaces --caller` to see what Taube detects. See [Identify the calling conversation](cli.md#identify-the-calling-conversation).

| Message | Cause | Remedy |
| --- | --- | --- |
| `caller_required: Taube could not detect a caller conversation ID. Retry with --caller-harness NAME and --caller-session-id ID for this conversation.` | Taube runs in a plain shell, a script or a harness that supplies no conversation ID. | Retry with `--caller-harness NAME --caller-session-id ID`. In automation, use a stable ID of the invoking job. |
| `caller_ambiguous: Caller detection is ambiguous. Retry with --caller-harness NAME and --caller-session-id ID for this conversation.` | Several hosts signal a caller, or Taube cannot read the inherited signal snapshot. | Retry with the same pair. |
| `caller_conflict: The supplied caller conflicts with the detected caller. Omit --caller-harness and --caller-session-id and retry. Run taube surfaces --caller to see the detected identity.` | You passed the caller flags inside an agent that Taube detects, and the pair differs. | Omit both flags and retry. |
| `caller_invalid: Supply --caller-harness and --caller-session-id together, exactly once each.` | One flag is missing or repeated. | Supply both flags exactly once. |
| `caller_invalid: --caller-harness and --caller-session-id both need nonblank values.` | A value is empty. | Supply nonblank values. |
| `caller_invalid: Start --caller-harness with a letter or digit. Use only ASCII letters, digits, dots, underscores or hyphens.` | The harness label has other characters. | Use a label such as `shell` or `github-actions`. |

## The target is unknown

**Message:** `Unknown target ID. Browse taube surfaces --registry for available IDs.` When a registry entry matches the name, the message ends with `Matches: ID → REGISTRY_ID.` instead.

**Cause:** The name isn't a registry ID, an alias or a configured target.

**Remedy:** Run `taube surfaces` for local targets and `taube surfaces --registry` for the catalog. Use the suggested registry ID. See [Targets and launchers](cli.md#targets-and-launchers).

## The instruction is empty

**Message:** `Supply a non-empty instruction with --prompt, --prompt-file or stdin.`

**Cause:** The dispatch got no text.

**Remedy:** Pass `--prompt TEXT` or `--prompt-file FILE`, or send a non-empty brief on stdin.

## The target is not signed in

**Message:** `Authentication required. Sign in to TARGET before dispatching.`

**Cause:** The adapter returned ACP error `-32000`. Taube records `authenticated: false` for the target.

**Remedy:** Sign in with the target's own CLI. Then run `taube auth check TARGET`. See [Authentication and permissions](permissions.md).

## The run fails with a permission error

The agent wanted to use a tool and didn't get permission, or its session mode wasn't available. The run ends with status `failed` and exit code 1. The record has `failure.code` and, when known, the tool kind, title and name. See [Authentication and permissions](permissions.md).

| `failure.code` | Message | Cause | Remedy |
| --- | --- | --- | --- |
| `permission_required` | `The adapter requested permission during a non-interactive dispatch.` followed by `Use --allow KIND[:PATTERN] or --permission-mode caller.` | The permission mode is `deny`, the default. The target asked for permission and no allowance matched. | Grant the tool up front with `--allow KIND` or `--allow execute:GLOB`, or use `--permission-mode caller` and answer the request. |
| `permission_required` | `The ACP permission request was cancelled.` followed by the same hint | In caller mode, the caller answered with `--cancel`, the request expired after 60 seconds or Taube could not admit it. | Answer with `taube sessions permission ID REQUEST_ID --option OPTION_ID` before `expiresAt`. Then use `taube sessions continue ID` if the adapter can load the run. |
| `permission_rejected` | `The caller rejected the ACP permission request.` | The caller selected a reject option and the adapter ended the turn. | None, if the rejection was intended. |
| `mode_unavailable` | `The adapter does not advertise the MODE mode.` | `--accept-edits` needs a session mode this adapter lacks. | Use `--allow` or `--permission-mode caller`. Check `modeIds` in `taube surfaces TARGET --models`. |
| `mode_unconfirmed` | `The adapter did not confirm the MODE mode.` | The adapter did not confirm the mode switch. | Retry, or use `--allow` or `--permission-mode caller`. |

When the message names a tool, it has `Tool: KIND / TITLE.` between the two parts.

Your answer to a permission request can fail too.

| Message | Cause | Remedy |
| --- | --- | --- |
| `Permission request is unknown or has expired.` | The request ID is wrong or the 60 seconds have passed. | List the pending requests again with `taube sessions permissions ID`. |
| `That option was not offered for this permission request.` | The option ID is not in the request's list. | Use an option ID from the pending list. |
| `{"error":"stale"}` | An interrupt cancelled the turn and its pending requests. | None. The request no longer exists. |
| `The session worker is no longer running.` | The dispatch ended and left a permission descriptor. | Read the outcome with `taube sessions wait ID`. |

## Dispatch cannot create a worktree

| Failure code | Cause | Remedy |
| --- | --- | --- |
| `worktree_not_a_repository` | The working directory is outside a Git work tree or in a bare repository. | Run inside a checkout or pass `--cwd DIR` pointing to one. With `--host NAME`, use a path on that host. |
| `worktree_base_unknown` | The requested `--worktree-base REF` does not resolve to a commit, or the current branch has no commits. | Check the ref in that checkout. Make the first commit or pass `--worktree-base REF` with an existing commit. |

## A name is already taken

| Message | Cause | Remedy |
| --- | --- | --- |
| `request_id_conflict` with `Request ID NAME already exists for this dispatcher and names a different request.` | This request ID already names a different dispatch in the selected scope. | Repeat the original dispatch for its receipt, or use a fresh request ID for different work. |
| `request_id_legacy` with `Request ID NAME already exists for this dispatcher. Receipt replay is unsupported for the classic registration.` | The name belongs to a registration made before receipt replay, so Taube cannot compare the request. | Collect the original run with `sessions wait --request-id NAME`, or use a fresh request ID. |
| `Request ID NAME already exists for this dispatcher.` | A duplicate name outside receipt replay, such as an unnamed-scope or foreground duplicate. | Collect the original run with `sessions wait --request-id NAME`. |
| `host_too_old` | The requested operation requires receipt replay and the receiver lacks it. | Use a receiver that advertises `request-replay-v1`. |
| `receiver_home_unverified` | Taube could not verify the receiver identity or the binding for this request. | Reconcile the original receiver home before retrying. See [Remote hosts](remote-hosts.md). |
| `request_start_uncertain` | Taube could not prove that the original attempt can safely start. | Inspect the original request with `sessions wait --request-id NAME`. |
| `Group NAME already exists for this dispatcher.` | Group names are unique per dispatcher. A failed registration keeps the name reserved. | Choose another group name. |
| `Worktree path or branch already exists: NAME.` | `.worktrees/NAME` or the branch `taube/NAME` is in use. | Pass another name with `--worktree NAME`, or [remove the old worktree](cli.md#remove-a-dispatch-worktree). |

## A session or name is not found

| Message | Cause | Remedy |
| --- | --- | --- |
| `Session ID was not found in the selected scope.` | The session belongs to another dispatcher or another Taube home. | Select the scope with `--dispatcher ID` or `--all`. Check `taube --print-home`. For a remote run, add `--host NAME`. |
| `No request ID "NAME". Use --alias "NAME" to select this alias.` | The name is an alias, not a request ID. | Pass `--alias NAME`. |

## The session is queued or the queue times out

| Message | Cause | Remedy |
| --- | --- | --- |
| `Queue timeout after N ms.` with `failure.code: "queue_timeout"` and exit code 1 | No slot became free within `queueTimeoutMs` or `--queue-timeout-ms`. | Raise the timeout or the limits, or wait for running sessions to finish. See [Limit concurrent sessions](configuration.md#limit-concurrent-sessions). |
| `Session ID is queued.` with `Next: taube sessions wait ID or taube sessions stop ID.` | `sessions send` needs a running adapter. | Wait until the session runs, or stop it. |

If a crashed runner keeps a slot, verify that its adapter has stopped and release the slot with `taube sessions stop ID --force`.

## The follow-up target has finished

**Message:** `Session ID is completed.` The status can also be `failed` or `interrupted`. For `sessions send`, a second line names the next command.

**Cause:** A finished dispatch is closed to further messages.

**Remedy:** Use the printed `taube sessions resume` command for a completed run or `taube sessions continue` for a failed or interrupted run. See [Resume a native session](resume.md).

## The run is interrupted with `owner_lost`

**Message:** The record shows `status: "interrupted"`, exit code 130 and `failure.code: "owner_lost"`.

**Cause:** The process that owned the run died before it saved a result, for example after a reboot or a kill.

**Remedy:** Run `taube sessions continue ID`. See [Continue a failed or interrupted run](resume.md#continue-a-failed-or-interrupted-run).

## An interrupt fails

`taube sessions send --interrupt` prints one JSON line with `status: "error"`, a `code` and a `message`, and exits 1. A forced stop exits 2. See [Interrupt the running turn](follow-ups.md#interrupt-the-running-turn).

| Code | Message | Cause | Remedy |
| --- | --- | --- | --- |
| `not_owner` | `Session ID belongs to dispatcher NAME. Use --force to interrupt.` or `Session ID has no owning dispatcher. Use --force to interrupt.` | Only the owning dispatcher can interrupt. Taube reads the interrupting dispatcher from the environment, not from `--dispatcher`. | Set `TAUBE_DISPATCHER` to the owning dispatcher, or add `--force`. |
| `not_owner` | `Could not identify the interrupting dispatcher. Set TAUBE_DISPATCHER or run the command from a detected caller.` | A forced interrupt needs an actor. | Set `TAUBE_DISPATCHER` or run from a detected caller. |
| `interrupt_pending` | `Another interrupt of this session is pending.` | A second interrupt arrived before the first was settled. | Wait for the first result. |
| `not_running` | `Session ID is completed.` or another status | The run ended before the redirect. | Use `sessions resume` or `sessions continue`. |
| `unsupported` | `This session runner does not support interrupts.` or `Session ID has no interrupt channel.` | The runner comes from an older Taube version. Nothing was sent. | Use `taube sessions send` without `--interrupt`, or stop the run and continue it. |
| `outcome_unknown` | `The interrupt could not be confirmed and saved within N ms.` | The cancel and the handoff were not confirmed within the grace period. | Check the session with `taube sessions turns ID` before you act again. Raise `--interrupt-timeout-ms`. |
| `outcome_unknown` | `The delivery of the interrupt message is unknown.` or `The runner ended the session but could not save its final journal or session record.` | The runner could not record the outcome. | Check the session record and the turn history. |

A forced stop prints `status: "forced_stop"` and `"next":"taube sessions continue ID"`. The turn ignored the cancel for the whole grace period. The run ended `interrupted` with `failure.code: "interrupt_timeout"`. Run the printed command.

## A remote host fails

[**Experimental**](remote-hosts.md#remote-hosts). Ordinary SSH operations run in batch mode, so SSH can't ask you for a password or a host key. Use `taube hosts connect NAME` in a terminal for that.

| Message | Cause | Remedy |
| --- | --- | --- |
| `auth_required: run taube hosts connect NAME in a terminal`. `taube hosts` shows `auth_required (run: taube hosts connect NAME)`. | SSH denied the login in batch mode. The key has a passphrase that no agent holds, or the host accepts only a password. | Run `taube hosts connect NAME` in a terminal. For lasting access, load the key into an SSH agent or set up key login with `ssh-copy-id`. |
| `host_key_unknown: run taube hosts connect NAME in a terminal`. `taube hosts` shows `host_key_unknown (run: taube hosts connect NAME)`. | The host key is not trusted yet. This also applies to each jump host. | Run `taube hosts connect NAME` and confirm the key. |
| `host_key_changed: verify the host fingerprint independently` | The host key differs from the one in `known_hosts`. | Verify the fingerprint through a second channel before you accept it. Taube suggests no command, and `taube hosts connect NAME` would accept the new key. |
| `host_key_verification_failed: check the SSH host key configuration` | SSH rejected the host key without a confirmed cause. | Check `known_hosts` and the host key options of the destination. |
| `unreachable:` followed by the SSH error | SSH failed for another reason, such as a wrong name or a network error. | Test the destination with `ssh`. Check the `ssh` value of the host. |
| `incompatible_protocol: Use a compatible Taube receiver on NAME.` | The `taube` on the host answers with another host protocol version, or with none. | Install a matching Taube version on the host, 0.7.0 or later. Check `taube host-info --json` there. |
| `max_sessions_mismatch: maxSessions mismatch for NAME. Check the caller and receiver limits.` | The host entry and the receiver set different global limits. | Make both limits agree. |
| `Unknown host NAME. Add it with: taube config set hosts.NAME '{"ssh":"DESTINATION"}'` | The host is not configured. | Add it with the printed command. |
| `Remote dispatch requires --permission-mode deny; caller cannot relay across SSH.` | The effective permission mode is `caller`. | Pass `--permission-mode deny`. |
| `No eligible host.` | No candidate passed every [placement check](remote-hosts.md#choose-a-host). | With `--output json`, look for `errorCode: "no_eligible_host"`. Inspect each entry in `hosts` for its `name`, `reason` and `fix`. See the reasons below. |
| `Group dispatch does not support --host auto.` | The dispatch uses multiple `--target` specifications. | Use `--host NAME` for the whole group, or dispatch each job separately with a positional target and `--host auto`. |
| `--host-label and --host-wait-ms require --host auto` | The flags were used with a named host or without `--host`. | Add `--host auto` or drop the flags. |

If placement fails, look at the `reason` of each host and fix them one by one before you retry.

| Reason | What to do |
| --- | --- |
| `label_mismatch` | Compare the requested labels with the host configuration. |
| `connection_required` | Connect the approved destination in a terminal. Allow future automatic connections only with separate consent. |
| `adapter_missing` | Verify the launcher and the installed adapters on that host. |
| `adapter_auth_unknown`, `adapter_unauthenticated` | Check the login with `taube auth check TARGET --host NAME`. Sign in on the receiver if needed and check again. For the local machine, omit `--host NAME`. |
| `no_free_slot` | Look at the global and target capacity in `taube hosts --json`. Use `--host-wait-ms 30000` to wait up to 30 seconds for a slot. |

If `hosts` is empty, check whether you requested labels without any configured remote host. Labels exclude the local machine. Waiting can't fix a host key error, an incompatible receiver or a missing installation.

## A group does not start

**Message:** `Write-capable group members require --worktree or --shared-cwd.`

**Cause:** All members would share one directory, and the group may write: it has caller permissions, write allowances or a requested session mode.

**Remedy:** Pass `--worktree` to give each member its own worktree. If they may write in the same directory at the same time, pass `--shared-cwd`.

## The adapter does not start or exits

| Message | Cause | Remedy |
| --- | --- | --- |
| `Install uv (including uvx on PATH) to run NAME, or configure literal argv.` | The target is a Python distribution and `uvx` is not on `PATH`. | Install uv, or register a launcher with `taube registry add ID --argv CMD`. |
| `adapter exited with status N` | The adapter process exited with an error. | Run again with `TAUBE_DEBUG=1` and read the adapter's stderr. Check `PATH` and the [local launcher override](cli.md#local-launcher-override). For a missing Codex or Claude adapter, run `taube install codex npx` or `taube install claude npx`. |
| `The adapter exited before completing the ACP exchange.` | The adapter closed the connection early. | The same as above. |
| `taube: warning: adapter exited with status N after the turn completed` | The adapter failed its own shutdown after it answered. | None. The dispatch stays `completed` with exit code 0. |

If the adapter rejects a model or effort value, select a value it advertises. Run `taube surfaces TARGET --models`.

[CLI reference](cli.md) · [Concepts](concepts.md)
