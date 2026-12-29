# CLI reference

Look up commands, flags, output fields and exit codes here. If Taube is new to you, start with [Getting started](getting-started.md) and [Concepts](concepts.md). If a command fails, see [Troubleshooting](troubleshooting.md).

These guides walk you through a task: [configuration](configuration.md), [permissions](permissions.md), [parallel jobs and groups](parallel-jobs.md), [follow-ups and interrupts](follow-ups.md), [resume and continue](resume.md), [workflows](workflow.md), [experimental remote hosts](remote-hosts.md#remote-hosts) and the [local test adapter](test-adapter.md).

A few words appear everywhere on this page:

- A **target** is the agent you send work to, such as `codex`. Its **adapter** is the program that Taube starts and talks to over the Agent Client Protocol (ACP).
- A **dispatch** sends a prompt to a target and opens a fresh **session**. A follow-up can continue an existing conversation.
- The **caller** is the conversation that started the job. The **dispatcher** is the name that groups its jobs. Most commands show only the jobs of the current dispatcher.

`npx @losoft/taube` and an installed `taube` accept the same commands.

| Command | What it does |
| --- | --- |
| `npx @losoft/taube surfaces` | Lists detected adapters, private installs, configured targets and legacy aliases with their availability, launchers and last authentication check. |
| `taube surfaces [--full] [--host local \| --host NAME \| --all-hosts]` | [**Experimental**](remote-hosts.md#remote-hosts). Inspect [configured hosts](remote-hosts.md#inspect-hosts-and-adapters). Use `--host local` for local targets only. |
| `taube surfaces --full` | Adds the registry entry for each target that has one. |
| `taube surfaces --registry` | Prints stable registry metadata. |
| `taube registry add ID [--argv CMD [ARGS...]]` | Pins a catalog entry or defines a local adapter. `taube adapters add` is an alias. |
| `taube registry remove ID` | Removes an entry from the user overlay. |
| `taube install --update [TARGET]` | Checks and updates one installed adapter or all installed adapters. |
| `taube install TARGET npx\|binary` | Installs one explicitly selected registry distribution under the Taube home. |
| `npx @losoft/taube surfaces --caller` | Prints the caller detected in the current environment. Reads no session or authentication data and starts no adapter. |
| `npx @losoft/taube surfaces [TARGET] --models [--cwd DIR] [--full] [--host NAME]` | Queries the selected adapter, or the targets on the selected machine when TARGET is omitted, for model IDs you can pass to `dispatch --model`. |
| `npx @losoft/taube dispatch <target> [options]` | Sends an instruction from stdin, `--prompt`, or `--prompt-file` to a fresh target session. |
| `npx @losoft/taube dispatch --session ID --prompt TEXT` | Sends a follow-up to an existing conversation by Taube ID. |
| `npx @losoft/taube dispatch [<target>] --alias NAME --prompt TEXT` | Finds or starts a conversation by alias in the calling conversation and project. |
| `npx @losoft/taube sessions [list] [options]` | Lists sessions as JSON, newest first. Defaults to the current dispatcher and supports [caller scope](#read-sessions-by-caller). |
| `npx @losoft/taube sessions compact [ID] [options]` | Queues the harness’s advertised context compaction command on a live session. |
| `taube sessions permissions ID` | Lists pending permission requests for a live dispatch in caller mode. |
| `taube sessions permission ID REQUEST_ID` | Accepts one decision with `--option OPTION_ID` or `--cancel`. |
| `taube sessions questions ID` | Lists a session’s questions and answers. |
| `taube sessions answer ID [options]` | Answers the open question with a choice or text. |
| `taube sessions attachment ID ATT -o DIR` | Fetches a recorded question or answer attachment. |
| `npx @losoft/taube sessions prune --older-than 30d [options]` | Previews eligible session records and transcripts. Add `--apply` to remove the selection. [**Experimental**](remote-hosts.md#remote-hosts). Use `--host NAME` to prune on a configured SSH host. |
| `taube sessions push ID [--host NAME] [--dispatcher ID]` | [Retry delivery](#repository-results) of the pinned commit without restarting the agent or forcing an update. |
| `taube sessions fetch ID --host NAME [--into DIR] [--dispatcher ID] [--json]` | [**Experimental**](remote-hosts.md#remote-hosts). [Retrieve a pinned result](#transfer-an-unpushed-commit) into a local Git ref. |
| `taube sessions release-route --request-id NAME [--dispatcher ID] [--caller-harness NAME --caller-session-id ID]` | [**Experimental**](remote-hosts.md#remote-hosts). [Release a saved route](remote-hosts.md#recover-a-lost-receipt) after verifying the original receiver. |
| `npx @losoft/taube sessions resume ID --prompt TEXT` | Starts a new Taube run in the completed run’s native ACP conversation. See [Resume a native session](resume.md). |
| `npx @losoft/taube sessions continue ID` | Continues a failed or interrupted run in its native ACP conversation. Accepts a Taube ID or `--request-id NAME`. See [Continue a failed or interrupted run](resume.md#continue-a-failed-or-interrupted-run). |
| `npx @losoft/taube sessions send [ID] [options]` | Queues a follow-up for a running dispatch selected by session ID, `--request-id NAME`, or `--alias NAME`. With `--interrupt`, it cancels the running turn and runs the message next in the same run. |
| `npx @losoft/taube sessions stop (ID \| --request-id NAME \| --alias NAME) [options]` | Requests graceful cancellation of a running dispatch. |
| `npx @losoft/taube sessions wait [IDs...] [options]` | Returns terminal records. Use `--until-question` to also return when a selected session has an open question. Use `--any` to return as soon as one finishes. |
| `npx @losoft/taube sessions turns [ID] [--watch [--deltas]] [options]` | Reads the ordered conversation by session ID, `--request-id NAME`, or `--alias NAME`. |
| `npx @losoft/taube sessions watch [options]` | Streams session changes as newline-delimited JSON by default. |
| `taube workflow list`, `taube workflow show NAME` | [Discover workflows](#workflows) and inspect settings before validation or execution. |
| `taube workflow run FILE --detach`, `taube workflow wait RUN` | [Supervise a detached workflow](workflow.md#supervise-detached-workflows) and collect its result. |
| `taube workflow decision RUN (--wait \| --ack ID)` | [Collect or acknowledge a terminal decision](#collect-a-workflow-decision). |
| `taube repositories check URL --ref REF [--host NAME] [--json]` | [**Experimental**](remote-hosts.md#remote-hosts). [Test fetch and push access](#check-repository-access) without starting an agent. |
| `taube repositories list [--host NAME] [--json]` | [**Experimental**](remote-hosts.md#remote-hosts). [Measure managed caches](#repository-inventory) on the selected machine. |
| `taube repositories prune --id CACHE_ID [--host NAME] [--apply] [--json]` | [**Experimental**](remote-hosts.md#remote-hosts). [Preview or remove one cache](#removing-one-repository). |
| `taube config get [KEY]`, `set KEY VALUE`, `unset KEY`, `add KEY VALUE`, `remove KEY VALUE` | Reads or changes `config.json` in the Taube home. See [Configure dispatch defaults](configuration.md#configure-dispatch-defaults). |
| `taube config list [--effective [--target ID]]` | Shows configuration with MCP registrations masked, or effective dispatch values and their sources. |
| `taube hosts [--passive] [--connected] [--json]` | [**Experimental**](remote-hosts.md#remote-hosts). Lists the local host and configured SSH hosts with reachability, load and free slots. |
| `taube hosts check NAME [--install\|--no-install] [--skip-auth] [--connected-only --master-generation GENERATION] [--json]` | [**Experimental**](remote-hosts.md#remote-hosts). Discover and verify the host launch environment. |
| `taube hosts connect NAME [--add-key] [--copy-key [KEY]] [--persist DURATION\|forever] [--no-check] [--install\|--no-install] [--skip-auth]`, `taube hosts disconnect NAME [--force]` | [**Experimental**](remote-hosts.md#remote-hosts). Open or close a reusable SSH connection to a configured host. Connect can ask in the terminal for a key passphrase, password or host key. |
| `taube host-info [--json]` | [**Experimental**](remote-hosts.md#remote-hosts). Prints this machine's host protocol version and status. Taube runs it on a remote host over SSH. |
| `npx @losoft/taube auth check <target> [--host NAME]` | Checks a target’s login status over ACP and saves the result. |
| `npx @losoft/taube --version` | Prints the package version. Short form: `-V`. |
| `npx @losoft/taube --print-home` | Prints the absolute Taube home path on one line. |
| `npx @losoft/taube --help` | Prints the full command reference. Short form `-h`. |

## Help and option syntax

`taube --help` prints the full listing, including `auth check` and `sessions release-route`. Use `taube hosts --help` for check, connect and disconnect. For narrower help try `taube sessions wait -h`, `taube sessions fetch --help` or `taube repositories check --help`. Use the long form `taube workflow decision --help`. Omit host arguments when asking for help.

Give each single-value option once, even when both values match. For example, two host selections fail with `Use --host only once.` before SSH. Dispatch accepts repeated `--target`, `--host-label`, `--allow`, `--mcp-server` and `--require-caller-tool` where applicable. A dispatch takes one request ID. A wait can repeat `--request-id` or `--alias` to select several jobs.

Starting in 0.4.0, use `--full` if you read `targets[].registry`. The default output includes `name` and, for registry targets, `registryId`.

If `taube` is on `PATH`, use `command -v taube` and `taube --version` to identify it. Check `taube --help` for the command and flags you need. A development symlink can have features from a different release. The 0.1.8 release added `sessions wait --any --include-result`. The 0.1.11 release added `sessions continue`. If your local CLI lacks a feature, check `npx --yes @losoft/taube@latest --help` before using that invocation.

Run this example from a coding agent that Taube detects. In a standalone terminal, [supply a caller identity](#identify-the-calling-conversation).

```sh
npx --yes @losoft/taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

Terminal dispatch JSON and the session record report `promptDelivered` for the opening prompt of that attempt. A resumed dispatch starts a fresh attempt. `false` means the prompt did not reach the adapter. `true` means Taube wrote the ACP request successfully or received its matching reply. `null` means delivery is unknown. Only `false` establishes that retrying cannot repeat work from that prompt.

Taube records the unknown state before writing to the adapter, so a killed dispatch can leave `null` even with no visible output. Read a follow-up or replacement's own `promptDelivered` in `sessions turns` using its message ID. A queue receipt only identifies the queued message. Older records without delivery evidence mean unknown.

## Configure dispatch defaults

Save the values you would otherwise type on every dispatch in `config.json`. Set model, effort and session mode under `defaults.targets.ID` only. Permission mode, allowances, interrupt notes and output can be global or per target. Use `taube config list --effective --target codex` to check the resolved values and sources. See [Configuration](configuration.md#configure-dispatch-defaults).

### Connect external MCP servers

Give the target access to an MCP server for one conversation. Pass one ACP server object per flag when you start it. This works for local conversations.

```sh
taube dispatch claude --mcp-server '{"type":"http","name":"assistant","url":"http://localhost:8787/mcp","headers":[]}' --prompt 'List the available routines.'
```

For HTTP or SSE use `type` set to `http` or `sse` and supply `name`, `url` and `headers` (an array of `{"name":"…","value":"…"}` pairs). For stdio supply `name`, an absolute `command`, `args` and `env` (the same pair format). Use unique names. Taube reserves `taube-caller` for its own tools. Missing transport support fails before prompting with `mcp_transport_unsupported`.

Set the top-level `mcpServers` array in the Taube home’s `config.json` for defaults. CLI entries replace that list for a new conversation. These grants apply to local dispatches outside workflows. An active session keeps its servers for queued messages. Follow-ups, `sessions resume` and `sessions continue` reuse the original registrations even if the defaults change.

Only grant access to trusted adapters and servers. A stdio server can execute a command. Headers and environment values go to the adapter and are stored in private session files in plain text. Taube excludes registrations from public session output and turn journals. Avoid passing secrets on the command line, where shell history and process listings can expose them. The `config get` and `config list` views mask `mcpServers` as `[private]`. Protect the [underlying config and session files](configuration.md#connect-external-mcp-servers).

## Limit concurrent sessions

You can cap how many sessions run at the same time. Set `maxSessions`, `maxSessionsPerTarget` and `queueTimeoutMs` in `config.json`, or pass `--queue-timeout-ms MS`. A dispatch over the limit registers a queued session and waits for a slot. See [Configuration](configuration.md#limit-concurrent-sessions).

## Send a prompt to an existing conversation

`taube dispatch --session ID` or `taube dispatch --alias NAME` sends a new prompt to an existing conversation. See [Follow-ups and interrupts](follow-ups.md#send-a-prompt-to-an-existing-conversation).

## Dispatch options

The table lists every flag of `taube dispatch` with its default. `--installed-only` needs some explanation first.

With `taube dispatch TARGET --installed-only`, Taube starts only an adapter you already have. It skips adapter downloads, repairs and background update checks. One of these has to exist already:

- an executable configured for the working directory or user
- a verified matching adapter on PATH
- an existing managed or registered installation

Taube checks local files before it starts a new runner and rechecks the launcher when it starts. This also applies to recorded launchers on follow-up, resume, and continue. A configured command controls its own behavior after launch.

In JSON output, `failure.code` is `target_unknown` for an unrecognized target or `target_not_installed` for a known target without an eligible launcher. Each entry in `taube surfaces` includes the boolean `installedOnlyEligible` for the working directory.

<!-- generated:dispatch-options -->

| Option | Default | What it sets |
| --- | --- | --- |
| `--prompt TEXT` | Read stdin to EOF | Send this argument as the full instruction. |
| `--prompt-file FILE` | Read stdin to EOF | Read the entire UTF-8 file as the instruction. Relative paths start in the calling shell’s directory, including when you set `--cwd`. Choose one input flag. |
| `--mcp-server JSON` | `mcpServers` in config.json | Supply an HTTP, SSE or stdio MCP server for a new local conversation. Repeat to replace the configured list. |
| `--require-caller-tool NAME` | Unset | Fail before prompting if the adapter did not register the requested caller tool. Repeat to require multiple tools. |
| `--question-deadline DURATION` | Wait for the caller | Apply the recommendation after the question has been pending for this duration, for example `30s`. |
| `--allow KIND` or `--allow execute:GLOB` | Recorded allowances for follow-ups, otherwise the [configured](configuration.md#configure-dispatch-defaults) allowances | Repeat to grant multiple allowances on dispatch, resume or continue. On a new dispatch they add to the configured allowances. On a follow-up that starts a new run they replace the inherited list. A follow-up queued on a running session keeps its allowances; a different list fails. |
| `--permission-mode deny\|caller` | Recorded permission mode for follow-ups, otherwise the configured permission mode or `deny` | Choose who answers ACP permission requests for the new run. Also available on `sessions resume` and `sessions continue`. |
| `--accept-edits` or `--no-accept-edits` | Recorded request on resume, otherwise the configured or adapter session mode | Require the adapter to confirm the corresponding session mode before sending the prompt. See [Permissions](permissions.md). Running sessions reject both flags. |
| `--no-allow` | Omitted | Clear configured or inherited allowances. Conflicts with `--allow`. Running sessions reject this flag. |
| `--detach` | Off | Return a JSON registration receipt and continue the dispatch in a local background worker. |
| `--request-id NAME` | Unset | Give this dispatch a caller-chosen handle in its dispatcher scope. Choose a new name for each job. |
| `--output FORMAT` | Configured output or `text` | Stream the assistant’s text, or use `json` for one structured result on completion. |
| `--cwd DIR` | Current directory | Working directory for the adapter and the new session. Relative paths start from the current directory. |
| `--model ID` | Configured target model, otherwise the target session default | A model ID advertised by the target adapter. |
| `--effort LEVEL` | Configured target effort, otherwise the target session default | A value from the adapter’s `thought_level` setting. Taube also recognizes the uncategorized legacy IDs `reasoning_effort` and `effort`. |
| `--dispatcher ID` | Dispatcher from the environment, when available | Group dispatches and scope request IDs and session lookups. |
| `--session-mode ID` | Configured target `sessionMode`, otherwise the adapter default | Request an advertised session mode, independently of `--permission-mode`. See [Session mode and permission mode](permissions.md#session-mode-and-permission-mode). Choose one of `--session-mode`, `--accept-edits` and `--no-accept-edits`. The deprecated `--mode ID` is still accepted as an alias: it warns on stderr, and a different value next to `--session-mode` fails. |
| `--result-file PATH` | Unset | Save the latest turn’s answer to PATH. See [Wait and collect results](parallel-jobs.md#wait-and-collect-results). |
| `--setup PROFILE` | Off | Run an approved setup profile in each new worktree before launching the adapter. |
| `--worktree [NAME]` | Off | Run the new conversation in its own Git worktree. See [Dispatch in a git worktree](#dispatch-in-a-git-worktree). |
| `--host NAME\|auto` | Local | [**Experimental**](remote-hosts.md#remote-hosts). Run on a configured SSH host. Use `auto` with a positional target to let Taube pick a host. |
| `--host-label LABEL`, `--host-wait-ms MS` | No label, `0` | [**Experimental**](remote-hosts.md#remote-hosts). With `--host auto`, require a host label (repeatable) or wait for a free slot. |
| `--repo-local DIR [--ref REF]` | Off | Send a committed snapshot and its history to a named host. Defaults to HEAD. |
| `--repo URL --ref REF` | Unset | [**Experimental**](remote-hosts.md#remote-hosts). Use only with approval to [publish the run branch](remote-hosts.md#deliver-a-branch), even without new commits. Fetch into a fresh worktree in place of `--cwd` and `--worktree`. |
| `--allow-project-launcher` | Off | [**Experimental**](remote-hosts.md#remote-hosts). Allow `agents.*.argv` in the fetched `.acpxrc.json` to replace the host adapter command for this `--repo` or `--repo-local` dispatch. Use an isolated account for untrusted repositories. |
| `--caller-harness NAME --caller-session-id ID` | Automatic detection | Supply the calling harness and its conversation ID together after `caller_required` or `caller_ambiguous`. Also available on `sessions resume` and `sessions continue`. |
| `--installed-only` | Off | Require a local launcher and skip downloads, repairs and background update checks. The text above the table lists what counts as installed. |
| `--session ID` | Unset | Send a follow-up to an existing Taube conversation. Give no target and choose one of `--session` and `--alias`. See [Follow-ups and interrupts](follow-ups.md#send-a-prompt-to-an-existing-conversation). |
| `--alias NAME` | Unset | Select the latest linked run in this caller conversation and project, or start a new alias when you also give a target. Conflicts with `--request-id` and `--session`. |
| `--queue-timeout-ms MS` | Configured `queueTimeoutMs` | Limit the time a queued session waits for a slot. See [Limit concurrent sessions](configuration.md#limit-concurrent-sessions). |
| `--target SPEC` | Unset | Add `TARGET[,model=ID][,effort=LEVEL][,label=NAME]` to a group dispatch. Repeat for each participant and add `--detach`. See [Send the same brief to a group](parallel-jobs.md#send-the-same-brief-to-a-group). |
| `--group NAME` | Generated `g-<8 hex>` | Name the group of a dispatch with several `--target` specifications. The name is unique within its dispatcher. |
| `--shared-cwd` | Off | Let write-capable group members share one directory instead of using `--worktree`. Needs several `--target` specifications. |
| `--result-dir DIR` | Unset | Save the answer of each group member in DIR. Needs several `--target` specifications; use `--result-file` for one session. |
| `--worktree-base REF` | HEAD of the current checkout | Start the `--worktree` at REF. Requires `--worktree`. |

<!-- /generated:dispatch-options -->

### Managed repository transfers

With `--repo` or `--repo-local`, Taube prepares a fresh checkout on the machine that runs the agent. This section lists the rules for these checkouts. For the steps, see [Choose a checkout](remote-hosts.md#choose-a-checkout).

Choose `--repo URL --ref REF` only with approval to [publish a branch](remote-hosts.md#deliver-a-branch), even for a review with no new commits. Otherwise use an existing receiver checkout or an approved [local transfer](remote-hosts.md#send-an-unpushed-commit). For the repository URL, use a path on the receiver or a Git, HTTP, HTTPS, SSH or file URL. Configure access through the receiver’s credential helper or SSH settings. Omit passwords, tokens, query strings and fragments. The exact URL spelling identifies the cache. Paths resolve on the executing machine. Use a username only with SSH. Public inventory and session metadata redact URL credentials.

For managed transfers, Taube disables Git hooks, HTTP redirects, the Git `ext` transport and recursive submodule transfers. It clears Git directory, index and object-path overrides and injected configuration entries. In managed caches, it rejects unsafe settings such as executable filters and matching URL rewrites that change the destination. Use the final URL and a trusted receiver account. These checks cover Taube’s Git commands. Setup and agent commands run with the account’s privileges.

Git fetches the full history of the requested ref with `fetch.fsckObjects` enabled. If Git rejects old objects, inspect the source with `git fsck` and repair the source before retrying. Fetch and push time out after 60 seconds without progress or 30 minutes total. Set `TAUBE_REPO_IDLE_MS` and `TAUBE_REPO_TOTAL_MS` to positive millisecond counts in the receiver environment to adjust these limits.

For `git_missing`, run `taube hosts check NAME` on the caller. For `repo_config_unsafe`, inspect the cache configuration and the corresponding receiver record under `~/.taube/repository-state/`. Taube claims the cache during preparation. If registration fails, rollback can leave a claim when checkout contents or ownership changed. Preserve those files for recovery. Never copy a marker to establish ownership of a replacement directory.

### Dispatch in a git worktree

A worktree gives the agent its own copy of the files, so it can edit without touching yours. Pass `--worktree [NAME]` on a new dispatch to create `.worktrees/NAME` in the main checkout on branch `taube/NAME`. The start commit defaults to the current checkout’s HEAD. Use `--worktree-base REF` to choose another commit. The agent starts in the same relative subdirectory as `--cwd`. Taube resolves the adapter configuration in the original directory. Uncommitted changes stay there. Taube adds `/.worktrees/` to the local Git exclude file if needed.

If Git fails to add the worktree, Taube removes the branch it created so you can retry with the same name. It keeps the branch if it has moved from the start commit or is checked out.

Use letters, digits, dots, underscores or hyphens for the name. Start with a letter or digit, use at most 129 characters, and avoid `..`, a trailing dot or a `.lock` suffix. The default is the request ID, or `run-` plus the first eight characters of the session ID. Request IDs from different dispatchers can collide in the same repository. Choose an explicit name in that case.

The detached receipt, foreground JSON result, session record and wait entry include the path, branch, starting commit (`base`), requested ref or original branch (`baseRef`), `dirtyAtStart`, and the creating session’s `rootSessionId`. Follow-ups reuse the worktree and start their own sample sequence. The receipt starts with `changes: null`. At each turn end and at session end Taube measures changed files, lines added and removed, commits since the base, uncommitted entries, merge status and whether the worktree exists. Each Git call has a 10-second timeout. On error the record retains the previous counts and adds `changesError`. Watch emits one ordered status event per sample, including before a replacement snapshot. Status filters apply to each sample.

For a local checkout-based worktree, `dirtyAtStart` is true when the source checkout had uncommitted changes and the worktree starts at that checkout's HEAD commit, leaving those changes behind. SSH-forwarded and managed repository worktrees report `false`. For `--repo-local`, check `worktree.repository.sourceDirty` for changes left in the caller’s checkout.

The Claude permission pane refuses shell grants outside the caller’s directory. This also applies to worktree shell requests in caller permission mode.

## List sessions

See what is running and what has finished. By default, `taube sessions` lists the current dispatcher’s work across working directories. Two conversations that use the same dispatcher see the same list. `--mine` makes that default explicit. Use `--dispatcher ID` to look up another dispatcher, or `--all` for all dispatches in the same Taube home. Each view accepts a status filter.

```sh
npx @losoft/taube sessions --status running
npx @losoft/taube sessions --dispatcher review-42 --status finished
npx @losoft/taube sessions --all
```

A limited dispatch begins as a queued session. Once admitted, the session is `running` until the dispatch ends. The `finished` filter matches `completed`, `failed`, and `interrupted`. You can filter by each of those outcomes separately. Each record includes a Taube `id`, the target and dispatcher, working directory, timestamps, exit code, and the adapter's `acpSessionId` once available. If the owner dies before it saves a result, Taube reports `interrupted` with exit code 130 and `failure.code: "owner_lost"`. The finish time uses the last lease renewal or, if the lease is missing, the time Taube detected the loss. It is always at least the session start time.

A running dispatch renews its lease every 15 seconds. If Taube can verify that the owner is alive, the session stays running. When process identity is unknown, for example across PID namespaces, a missing lease or a lease older than 90 seconds marks the owner as lost. On a host suspended longer than 90 seconds, a reader in another PID namespace can mark a live session interrupted. Its runner aborts when it wakes and finds the terminal record. A reader that can verify the owner in the same namespace keeps it running. The record lock supports processes and containers on one kernel. Sharing a Taube home between hosts over a network filesystem is unsupported.

### Read sessions by caller

Use `taube sessions [list] --output text` or `taube sessions watch --output text` for a terminal view. List prints a header and one line per session. Watch prints one line per session in a snapshot, one per status update, and `(no sessions)` after the timestamp for an empty snapshot. The timestamp is the recorded start time for list and the UTC emission time for watch.

For runs relayed over SSH, `taube sessions list` and `taube sessions watch` can include `origin.hostname`, the short name of the sending machine. In text output they append it to rows that have it. The list header includes `ORIGIN` when a displayed row has a hostname. Scope and permissions still use the dispatcher and caller.

An empty scoped `taube sessions list` in JSON includes `outOfScope.sessions` and `outOfScope.remote`. The first counts sessions outside the selected scope matching the status filter. The second counts how many have a valid stored origin. Both counts can be zero. A nonzero out-of-scope count prompts a hint to use `--all`. In JSON mode the hint goes to stderr.

Each row shows the time, first eight characters of the session ID, request ID, target, status, model/effort and context usage (used/size). A dash marks a missing value. The model comes from `reportedModel` when available, then the confirmed adapter option (which can be an alias), then the requested model. Effort uses the confirmed value when available and otherwise the requested value. Text formatting is unstable. Programs should use JSON, the default for both commands.

To select the work of one conversation across dispatchers, pass the caller pair, `--caller-harness` and `--caller-session-id`. It works with `sessions list`, `sessions turns`, and `sessions wait` in the selected Taube home. Taube Monitor can use this scope for its list and transcript reads.

```sh
taube sessions list --caller-harness claude --caller-session-id "$conversation_id"
taube sessions turns "$session_id" --caller-harness claude --caller-session-id "$conversation_id"
taube sessions wait "$session_id" --caller-harness claude --caller-session-id "$conversation_id"
```

Taube matches the exact stored host and conversation ID from a `detected` or `provided` caller. For an older record with no `caller` field, Taube matches only the exact dispatcher `NAME:ID`, such as `claude:CONVERSATION_ID`. A null, unknown, incomplete, or different caller cannot match through the dispatcher. The query uses the supplied pair regardless of the invoking shell's caller or dispatcher.

Supply both flags exactly once and omit `--mine`, `--dispatcher`, and `--all`. Combine the caller scope with `--status` for lists or `--watch` for turn history. If a request ID is shared by several matching sessions, use the Taube session ID. Caller filtering uses the same local file permissions as dispatcher filtering.

With caller scope, `sessions wait` accepts an existing Taube session ID or request ID. Use a dispatcher scope to wait for a request ID to register.

### Choose the dispatcher

The dispatcher decides which jobs a list shows and which request IDs belong together. Usually you don't set it. Taube chooses the dispatcher for dispatch, resume, and continue in this order.

1. An explicit `--dispatcher ID`.
2. The exact value of a nonblank `TAUBE_DISPATCHER`.
3. A single conversation ID from `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`, prefixed by `codex:` or `claude:`.
4. The accepted manual pair as `NAME:ID`.

A dispatched agent receives its own Taube session ID as `TAUBE_DISPATCHER`. Its default list shows its direct children. If dispatch finds no dispatcher, it records a null dispatcher. For example, this can happen with a detected Grok caller. Use `--all` to see these records. A process ID helps Taube detect interrupted work.

Set `LOSOFT_TAUBE_HOME` to choose where Taube stores session metadata, authentication results, and turn history. The default is `~/.taube`. Taube resolves relative paths from the directory where you invoke it.

Run `taube --print-home` to check the resolved path. For follow-up commands, use that absolute path in `LOSOFT_TAUBE_HOME`, especially when working from another directory. The probe creates no directories, reads no stored data, and starts no adapters. A path with a line break causes an error.

If you still set `LOSOFT_TABE_HOME`, set `LOSOFT_TAUBE_HOME` to the same directory to keep your history. Taube reads the old spelling only when the canonical variable is unset or blank. Child processes receive the resolved path in `LOSOFT_TAUBE_HOME`.

New dispatches save their full prompts and visible assistant replies locally by default in `turns/<session-id>.ndjson` under that directory. These can contain source code or other private material. Session listings and status watches expose metadata. Turn history is read separately, for one session at a time. Dispatcher filters share the file permissions of the local OS account.

### Identify the calling conversation

Taube records which conversation started a job. Inside Claude Code or Codex it usually detects this by itself. In a plain shell or in CI you have to name the caller.

Try `dispatch`, `sessions resume`, or `sessions continue` without caller flags first. If Taube can detect one caller with a conversation ID, it records that caller as `detected`. If detection fails or the flags are wrong, the command fails with one of these codes.

| Error code | Action |
| --- | --- |
| `caller_required` | Retry with `--caller-harness NAME --caller-session-id ID`. Taube has no usable caller conversation ID. |
| `caller_ambiguous` | Retry with the same pair. Taube could not resolve competing caller signals or read the inherited signal snapshot. |
| `caller_conflict` | Omit both flags and retry. The pair differs from the detected caller. |
| `caller_invalid` | Supply both flags exactly once with valid values. |

Caller errors on these commands exit with code 1 before registration. With `--output json`, the result includes matching `failure.code` and `errorCode` values and `sessionId: null`. The stderr diagnostic includes the same code. `workflow run` differs: it reports the message under `problems` and exits 2. Use `taube surfaces --caller` to inspect detection. If the probe cannot detect a caller, it returns `unknown`.

A manual harness label starts with an ASCII letter or digit. It can also contain dots, underscores or hyphens. Use a label such as `opencode` or `github-actions` regardless of the ACP target. Supply a nonblank ID from the calling harness. For automation without conversations, use a stable identifier for the invoking job. If detection fails, Taube records the pair as `provided`. A pair that matches a detected caller keeps `detected`.

If the manual pair supplies the dispatcher, reuse it on resume and continue. Both commands still look up the source in the selected dispatcher scope. For list, wait, watch, turns, send, and compact, select that scope with `--dispatcher NAME:ID` or set `TAUBE_DISPATCHER` for the lookup.

This GitHub Actions example retries after a caller detection error. It uses the job identity from the workflow environment and assumes no dispatcher is set. For matrix jobs, include the matrix dimensions that identify the job. See [GitHub Actions variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables).

```sh
caller_id="$GITHUB_REPOSITORY/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT/$GITHUB_JOB"
taube dispatch codex --detach --request-id review --prompt-file review.md \
  --caller-harness github-actions --caller-session-id "$caller_id"
taube sessions wait --dispatcher "github-actions:$caller_id" --request-id review
```

`sessions list`, `watch`, and `wait` show the saved `caller`. Two records can share `"dispatcher": "review"` and have different `caller.conversationId` values. Older records can omit `caller` or its source. Reading them preserves the original attribution.

| Caller host | Conversation ID in the environment that launched Taube |
| --- | --- |
| `claude` | `CLAUDE_CODE_SESSION_ID` in Claude Code subprocesses. [Claude Code environment variables](https://code.claude.com/docs/en/env-vars) |
| `codex` | `CODEX_THREAD_ID` |
| `grok` | `GROK_SESSION_ID` when supplied. Grok Build 1.0.98 documents it for hooks in its installed user guide (`10-hooks.md` and `05-configuration.md`). Ordinary tool shells can lack it. |

Taube captures the caller at invocation, including for a detached dispatch. Resume and continue capture the caller of the new invocation. A send to a running session keeps its original registration.

The read-only caller probe shows `unknown` for a missing ID or conflicting host signals. A tool-call or hook marker can signal a conflict even when only one host supplies an ID. Taube passes adapters a snapshot of their inherited caller signals. Nested Taube commands ignore matching values. If a host filters out the snapshot or starts outside Taube, an inherited ID can look current when the inner host supplies no competing signal.

| Field | What Taube records |
| --- | --- |
| `dispatcherCwd` | The Taube process’s working directory at invocation. A host shell can change directories before running Taube. |
| `dispatcherProject` | The Git worktree root found from that directory, or the invocation directory if discovery fails. |
| `cwd` | The requested target directory, resolved to an absolute path. Resume and continue reuse the source’s target directory. |
| `id` | The local Taube session ID. |
| `acpSessionId` | The target adapter’s session ID after attachment. |

The calling harness’s own working directory can differ from both recorded directories. Taube has no independent observation of it. Older records can omit the invocation directory fields.

## Coordinate parallel dispatches

Give each background job a request ID with `--detach --request-id NAME` and collect the jobs with `taube sessions wait`. See [Parallel jobs and groups](parallel-jobs.md#coordinate-parallel-dispatches).

If registration succeeds but the receipt is lost, [repeat the identical detached request](parallel-jobs.md#recover-a-lost-receipt) with the same caller, dispatcher and request ID. For automatic placement, keep the same caller home so Taube can [recover the receiver](remote-hosts.md#recover-a-lost-receipt). Changed inputs need a fresh request ID.

Tell dispatched agents to finish their work and collect background results within their turn. Taube provides no automatic wake-up when an internal job finishes. On Linux, Taube terminates background processes that retain the run marker when the dispatch finishes or stops. Run one blocking `sessions wait` per harness background job. Leave shell `&` out so the job stays active until the command returns.

### Send the same brief to a group

`taube dispatch --detach --group NAME --target SPEC --target SPEC` sends one prompt to several targets. See [Parallel jobs and groups](parallel-jobs.md#send-the-same-brief-to-a-group).

### Wait and collect results

`taube sessions wait` returns terminal session records. It can include the answers or save them with `--result-file` and `--result-dir`. See [Parallel jobs and groups](parallel-jobs.md#wait-and-collect-results).

```sh
taube sessions wait --any --request-id implementation --request-id tests --alias review
taube sessions wait --any --group compare --include-result --result-dir answers
```

For a group, supply one `--group` selector and save answers with `--result-dir DIR`. Reserve `--result-file PATH` for a single session. Repeat `--request-id` or `--alias` to select several jobs. With `--any`, running and queued sessions appear in `pendingSessionIds` and names awaiting registration appear only in `pendingRequestIds`. Successful `--any` JSON includes `pendingRequests`, an array of `{ sessionId, requestId, label }` in `pendingSessionIds` order, even when empty. Without `--any` or on an older receiver the field can be absent.

The first explicit request selector that resolves to each session supplies its `requestId`, including after deduplication and follow-ups. A session selected solely by UUID or alias has a null request ID. The selected session's group label takes precedence over its source's label. When neither is known, the label is null. A group wait uses the claim label and `<group>.<label>` request ID, including for pending claim IDs. With `--until-question`, the rows match the existing pending IDs. A selector wait returns an open-question session in `sessions` and a group wait also keeps that unfinished member pending.

## Stop a session

Stopping cancels an active or queued job. Use `taube sessions stop ID` or `taube sessions stop --request-id NAME` with the same dispatcher scope as `sessions send`. On acceptance, stop exits zero and prints `{"sessionId":"…","status":"stopping"}`.

The result depends on how the job runs. An interrupted foreground dispatch exits 130 and retains partial output. If only the final Git push was interrupted, [check delivery separately](#repository-results). Its JSON result reports `status: "interrupted"` and `exitCode: 130`. For a detached dispatch, the launcher exits at registration. Read the worker’s terminal record with `taube sessions wait ID` or `taube sessions watch --id ID --status finished --once`. A successful wait exits zero even when a selected job was interrupted.

For a lost owner, stop closes the record and prints `{"sessionId":"…","status":"interrupted"}` with exit code zero, including on repeated stops. Stop exits nonzero for other finished sessions, missing sessions, older runners without stop support, or an unconfirmed receipt. If acceptance is uncertain, check the session record.

To redirect the agent instead of ending the run, use [`sessions send --interrupt`](follow-ups.md#interrupt-the-running-turn).

Sessions created by 0.5.x lack leases. Taube can still detect a dead owner from its process identity or boot history. If the owner’s state is unknown and the stop channel is unreachable, use `taube sessions stop ID --force` to mark the session interrupted. A live 0.5.x runner in another namespace can continue working after a forced stop.

On Linux, Taube terminates background processes that keep its run marker when a dispatch finishes or stops. This includes shells in a separate process group. Taube needs to be able to read process environments in `/proc`.

A detached shell can outlive the dispatch on other platforms or if Taube cannot read the marker. To stop it, check the PID against the command and working directory. Then run `kill PID` on Unix or `Stop-Process -Id PID` in PowerShell.

## Choose a model and effort

Request a model with `--model` and a reasoning effort with `--effort`. Run `taube surfaces TARGET --models` to see which values a target accepts.

The dispatch JSON reports `selection.requested` for the requested model and effort and `selection.confirmed` for the values the adapter reported. A null value means the corresponding setting was omitted or unreported. This identifies the adapter’s selection, which can be a model alias. Taube verifies requested settings before the first turn of each run. Later turns use the adapter’s current settings, and updates such as an in-session `/model` change are saved in `selection.confirmed`.

Use a value from the target's `effortIds`. If Taube rejects an unsupported `--effort`, the error lists the advertised values. If the adapter advertises no values, the error says whether it supplied an effort option.

When `sessions resume`, `sessions continue`, or a follow-up to a finished run via `dispatch --session` or `dispatch --alias` loads a native session, Taube uses the source’s last confirmed model and effort as `selection.requested`. It restores the model before the effort and checks the adapter’s reported values before sending the prompt. If it cannot restore and confirm a saved value, the follow-up fails with an error. When Taube records a failed or interrupted restoration, `sessions continue` retries the original requested values. For any setting without a prior confirmation, Taube uses the adapter’s loaded setting.

## Compact the context of a running session

Use this when a long conversation needs room for another turn.

```sh
taube sessions compact --dispatcher review --request-id implementation
```

The running harness must advertise the `compact` command for this session. Taube queues it on the existing session and lets the active turn finish first. A queue receipt confirms acceptance. Read the recorded turn and the next reported `contextWindow` to see the outcome. The local turn history stays available.

## Prune sessions and workflows

Delete old session records, workflow journals and worktrees. Without `--apply`, the command is a preview and removes nothing.

```sh
taube sessions prune --dispatcher review --older-than 30d
taube sessions prune --dispatcher review --older-than 30d --apply
```

The first command previews the finished sessions eligible for removal. The second removes the selected session records and their recorded conversations. The default scope is the caller’s dispatcher. If Taube cannot identify it, supply `--dispatcher ID` or `--all`. Use `--all` to include other dispatchers. Age is measured from the recorded finish time. Sessions still running or without a reliable finish time are skipped. The working directories shown in Flugbuch are outside the scope of pruning.

For [experimental remote hosts](remote-hosts.md#remote-hosts), add the run’s `--host NAME` to either age-based pruning or explicit worktree removal. The dispatcher scope selects records on that host. `--all` widens that scope while ownership, workflow claims and active sessions still protect their checkouts. Session pruning leaves the host’s bare repository and branches on `origin` intact. See [Removing one repository](#removing-one-repository) for whole-cache cleanup.

For workflow journals, a recommended retention policy is 30 days and 1 GiB. Preview it with `taube sessions prune --older-than 30d --max-bytes 1073741824 --mine`. Age uses the terminal journal event. The byte limit applies to all workflow storage in the selected launching dispatcher scope. Taube selects the oldest eligible terminal runs first. With only `--max-bytes`, Taube considers only workflows. Add `--apply` to remove the selection.

A live or unknown owner, an active dependent, an unresolved worktree claim, local edits or an advanced branch protects the run. Taube verifies Git registration and ownership under the same lock used by dispatches entering the checkout. Active users in any dispatcher protect the tree, including retries in a subdirectory. A retained run keeps the session evidence it needs for continuation.

Both commands print a JSON summary. `selectedRunIds` and `deletedRunIds` list workflow selections and removals when present. `mode` is `preview` or `applied`. `selectedIds` and `selectedCount` identify and count eligible sessions. `deletedCount` counts sessions removed and is zero in preview mode. If any removal fails, Taube lists the affected IDs in `failedIds`, prints the errors on stderr and exits 1.

Preview and apply both save interrupted records when Taube detects a lost owner. When apply deletes a session, it also removes the session’s lease and lock files.

With `--apply`, Taube also removes permission descriptors for workers it can confirm have stopped in the selected dispatcher scope. This cleanup applies at any session age.

### Remove a dispatch worktree

You can remove worktrees by age together with their sessions, or one worktree by session ID.

Ordinary age-based prune keeps a worktree and its records while it is in use, dirty, detached from its recorded branch, or its branch has moved beyond the base. It removes a clean, idle worktree still on its original branch and base commit. Preview the outcome before applying it.

In both age-based preview and apply, `reason: "commits"` in `keptWorktrees` covers an advanced branch, uncommitted changes, or both. A dirty detached checkout reports `"commits"` because Taube checks dirty files first. A clean detached checkout reports `"detached"`.

```sh
taube sessions prune --remove-worktree ID --dispatcher review
taube sessions prune --remove-worktree ID --dispatcher review --apply
```

The first command previews changes in one worktree without deleting files or refs. The second removes the worktree and keeps the session record. You can apply directly. Applying it discards tracked and untracked changes, even without `--discard-commits`. Applying without that flag keeps the run branch and lists it in `keptBranches` as `"at-base"` if its tip equals the starting commit or `"moved"` if the tip has changed. A branch checked out elsewhere stays with reason `"checked-out"` even with `--discard-commits`.

To delete the run branch too, preview with `--discard-commits`, inspect the commit list, then add `--apply`. This also permits discarding detached commits that no other branch or tag saves. Use `--discard-commits` only with `--remove-worktree`. Unmerged commits discarded this way may be recoverable only through the reflog. Merging and opening pull requests are up to the caller.

A running session or an orphan whose adapter may still be alive blocks removal. Older runners cannot participate in the path lock. Avoid running one during removal. If Taube cannot verify an orphan’s adapter process, check that it has stopped before removing the worktree manually with Git.

The prune report lists retained worktrees and reasons in `keptWorktrees`. If another Git process moves or checks out the branch during deletion, inspect `keptBranches`. If prune is interrupted after deleting the ref but before repairing a concurrent checkout, run `git branch taube/<name> <base>` using the start commit from the record.

## Answer a callee question

A dispatched agent can ask you a question while it works, if it has the caller tools. You see the question, answer it, and the agent goes on.

A target that registers Taube’s caller tools over ACP can use up to three of them:

- `ask_caller` asks a question. It needs an available answer route.
- `progress` reports the current phase.
- `brief` rereads the dispatch instruction and question history after compaction.

Check the `callerTools` of the session in JSON to see which ones are available. If a new dispatch must fail before prompting when a tool is missing, pass `--require-caller-tool NAME`. `--require-tool NAME` is accepted too.

Fresh local Codex ACP 2.15.0 sessions can expose `ask_caller` with `--installed-only`, caller permission mode, a qualified registry installation and a live answer channel. This profile uses the default model, effort and session mode, and supports text and choice answers without attachments. Taube waits up to 15 seconds for a tool result, then uses a correlated follow-up. It does not shorten that wait to the remaining question deadline: a `--question-deadline` inside the wait applies the recommendation and returns it as the tool result. Native load sessions can expose `progress`. Native `brief` remains unavailable.

The agent supplies context, a finding, a question and a recommendation. For a text question, the recommendation contains `text` and `why`. For a single or multiple choice, it contains the recommended option’s `id` and `why`. Each option has an ID, a label and a consequence. A session can open one question at a time and ask up to three in total.

When `sessions wait --until-question` returns `questionPending: true`, inspect the question and answer using its session ID. Resume waiting after answering. Add `--include-attachments` to this JSON wait to include authorized attachments for open questions. If their combined size exceeds 256 KiB, the response includes attachment metadata and `attachmentsOmitted: "too_large"`.

```sh
taube sessions questions ID
taube sessions answer ID --question-id QID --choose B --comment "Use the existing storage format"
taube sessions answer ID --question-id QID --text "Use the existing storage format"
taube sessions answer ID --question-id QID --other "Use TOML" --attach example.txt
```

Choose one answer form. Use comma-separated option IDs for a multiple-choice answer and `--other` when the question allows free text. An answer can arrive as a tool result on a verified blocking route. Otherwise the agent receives a queued follow-up correlated by `answersQuestionId`. With `--question-deadline 30s`, Taube records and applies the recommendation after 30 seconds if the caller has yet to answer. The deadline can be from one second (`1s`) through 15 minutes (`15m`).

The agent can attach up to four files from its worktree. Repeat `--attach FILE` to include up to four caller files with an answer. Each file can be up to 10 MiB, with up to 20 MiB per submission. Supported types are PNG, JPEG, WAV, MP3, PDF and UTF-8 text. Taube uses inline content for supported types up to 128 KiB and a host-local resource link for larger files or other supported types. Use `taube sessions attachment ID ATT -o DIR` to fetch any recorded attachment by ID. With `--host HOST`, the download uses raw SSH stdout for bytes, verifies the file against the requested SHA-256 ID and publishes it only after successful transfer. An existing destination is preserved. Pruning the session removes its attachments.

Use the same `--host NAME` for questions, answers, waits and attachment retrieval on remote sessions. Remote answers use follow-ups and attachment bytes travel through the forwarded SSH command. For workflow steps, use `taube workflow questions RUN --wait` to find the pending step and its session ID, then answer that session.

When both question and permission routes are available, keep `sessions wait --until-question` and `sessions permissions ID --wait` active independently. Answer the exact question ID or permission request ID through its corresponding command. On a lost answer receipt, read question history before retrying the same answer and attachments. A committed answer keeps its receipt. A question holds its runner’s execution slot while pending. Without an explicit deadline, a live question expires after five minutes. After confirmed owner loss, the durable history determines whether a previously accepted answer can be recovered. The runner does not apply the recommendation after owner loss.

## Watch sessions

Follow jobs while they run. `taube sessions watch --id ID` streams live metadata and exits when that run finishes. It doesn't print the answer. To collect the result, use `taube sessions wait ID --include-result`.

`taube sessions watch` watches your own dispatches by default. In JSON mode it first prints one JSON line with `type: "snapshot"` and the matching `sessions` array. After the snapshot, each `type: "status"` line contains one new or updated session in `session`. A continuous watch emits updates for changes to status, `acpSessionId`, `permissionPending`, `lastActivityAt`, context window, confirmed model, confirmed effort, reported model, or origin hostname. After records are pruned, the watch sends a replacement snapshot. List and wait derive the current status from the record and lease. Watch, stop, and prune also save detected owner losses under the session’s record lock.

Continuous watch also reports changes to caller tool availability, pending questions, progress, `setup.status` and `worktree.delivery`. A terminal session can later gain delivery evidence through push or fetch. Read the updated record with `sessions list` after a watch by ID ends.

With Claude ACP 0.114.0, `/effort` changes the effort inside the running Claude session, but the adapter does not report that change over ACP. The watch and session record keep the last effort the adapter confirmed.

To check this, start `taube sessions watch --dispatcher effort-check` in one terminal. Then run the following command in another terminal using the same Taube home.

```sh
taube dispatch claude --dispatcher effort-check --effort low --prompt '/effort high'
```

Claude confirms the change to `high`. In the watch output, the completed session still shows `"effort":"low"` under `session.selection.confirmed`.

Since 0.9.0, the JSON session records from `list`, `watch`, and `wait` include `lastActivityAt` once Taube observes activity during a turn. It works even when the adapter sends no usage reports. Older records and runs with no activity omit it. A resumed run starts without a value. Finished runs keep their last observed time.

Taube publishes the first activity immediately. During a burst it groups activity-only writes and continuous watch updates into five-second intervals, publishing the latest time even if the agent goes quiet. Other updates, including cost changes, caller progress and completion, carry the latest time without waiting. Activity alone never triggers `--once`.

Session records from `list`, `watch`, and `wait` include `contextWindow` once an adapter reports valid ACP context usage. The `used` and `size` fields give the current usage and total capacity in tokens. Finished records keep the last reported values.

Since 0.9.0, `contextWindow.cost` holds the cumulative cost the adapter reports in `usage_update.cost`, for example `{"amount":1.25,"currency":"credits"}`. Taube omits the field until the first valid report for that run. It keeps the last value when a later update omits the cost or supplies a null or invalid value. A lower amount or a different unit replaces the previous report. Continuous watch emits a `status` line even when only the cost changes. Taube never estimates or converts costs.

```sh
taube sessions watch                            # Stream your dispatches
taube sessions watch --once --status finished   # Wait for the next terminal outcome
taube sessions watch --id "$session_id" --once  # Wait for one known Taube session
taube sessions watch --request-id tests --once  # Select a registered job by name
```

With `--once`, the command waits silently, prints one matching status event, and exits. With `--id`, a finished session returns immediately when it matches the filter. If its terminal status cannot match the filter, the command exits with an error. Use the Taube `id` from `sessions`. The usual `--dispatcher ID`, `--all`, and `--status` filters also apply. The caller pair is available only for `--alias` lookup. Read `session.status` and `session.exitCode` for the dispatch outcome. The watch command’s own exit code reports whether it delivered the event successfully.

When the selected session finishes, a continuous watch with `--id` exits with code 0. Only if the final record matches `--status` does the watch print it. A matching final record appears in the initial snapshot or a status event.

A shell tool that returns output only when a command exits can use `--once`. A tool that consumes streaming stdout can use the continuous form. The watcher reports the latest observed state, so a short dispatch may first appear as finished. Press Ctrl-C to stop a watch early.

## Inspect a conversation

Read the prompts and replies of a session, also while it runs.

```sh
taube sessions turns "$session_id" --mine
taube sessions turns "$session_id" --watch --all
taube sessions turns --request-id implementation --watch
```

By default, the command returns one JSON object. Named lookups use the current dispatcher. When a name is ambiguous under `--all`, select one dispatcher with `--dispatcher ID`. With `--watch`, Taube emits one JSON snapshot per line as the conversation changes and exits after the final snapshot. Each started turn has a number, status, timestamps, its original prompt and the visible assistant response. Follow-ups accepted by `sessions send` get their own turn when the adapter receives them. A session from before recording was introduced reports `available: false`.

Each turn with timed output or activity has an `events` array in journal arrival order. Text segments split at assistant message boundaries and intervening events. A tool call keeps its original position as its status or title changes. It includes a structured, redacted title, kind, optional tool name, start time and finish time. A null finish time means the tool was still open at the last update.

Tool events always carry `toolCallId`. Permission events omit `toolCallId` when it is longer than 256 UTF-16 code units. Each turn, and the events buffered before a prompt starts, admit up to 1000 distinct tool IDs. `omittedEvents` counts omitted initial tool observations; repeated invalid IDs, and overflow IDs beyond the deduplication limit, can count more than once. A run that ends before its first prompt keeps at most 1000 tools in `runEvents`; run-level omissions have no counter. An oversized ID does not set `firstOutputAt`.

Permission events keep their request ID, redacted description, offered options and request time. An admitted caller request includes its expiry. Watch the same event for its decision time and selected option. The `outcome` values are `pending`, `selected`, `denied`, `expired` and `cancelled`. The `decidedBy` values are `caller`, `deny`, `expiry`, `allowance`, `adapter`, `runner`, `interrupt` and null. Consumers treat unknown values as opaque strings. Correlate permission events by `requestId`. A valid `toolCallId` stays on the permission event even when the tool cap excludes the tool.

| outcome | decidedBy | optionId / optionKind | Cause |
| --- | --- | --- | --- |
| `pending` | `null` | null | Taube observed the request. A non-null `expiresAt` means Taube admitted it for a caller answer. With `expiresAt: null`, a `deny` or `runner` decision immediately replaces the pending event. |
| `selected` | `caller` | set | The caller answered with `--option`. A `reject_*` option kind means the caller rejected the request. |
| `selected` | `allowance` | set | An `--allow` spec matched. The `allowance` field holds that spec. |
| `denied` | `deny` | null | The permission mode was `deny` (the default). |
| `expired` | `expiry` | null | The caller did not answer before `expiresAt`. |
| `cancelled` | `caller` | null | The caller answered with `--cancel`. |
| `cancelled` | `adapter` | null | The adapter withdrew the request. Taube records `runner` if the connection was already aborted. |
| `cancelled` | `runner` | null | The run or connection ended, caller mode did not admit the request, or the end of a turn or run projected a pending request as cancelled. For a projected decision, `decidedAt` equals `finishedAt` and can be null. |
| `cancelled` | `interrupt` | null | An interrupt cancelled the turn. Each pending request of that turn is recorded once. A later answer to it returns `{"error":"stale"}`. |

Selection events show the previous and new model or effort. Display a selection dated before the turn start above its prompt. Display other events below the prompt in array order. A run that ends before its first prompt can have top-level `runEvents` and an empty `turns` array. Use the session status for its end line.

Old journals and empty turns can omit `events`. Display the prompt, the response at the turn start, and the end line in that case. Queued messages include `messages[].prompt` and `messages[].queuedAt` when recorded. A discarded message can carry `reason`: `interrupt` (dropped by `--discard-queued` or the replacement of an interrupt that did not run) or `forced_stop` (dropped by a forced stop after an interrupt).

A turn that an interrupt ended has `status: "interrupted"` and an `interruptedBy` object with `messageId`, `dispatcher`, optional `caller`, `at` and `outcome`. With `outcome: "redirected"`, the turn's `stopReason` is `cancelled`, and the next turn of the same run carries `messageId` equal to `interruptedBy.messageId`. Each turn has exactly one journal `end` entry and one `turn_end` delta; for a redirected turn, both carry `interruptedBy`, and the next turn's `start` follows them. With `outcome: "forced_stop"`, the `stopReason` is null, the run ended and no turn carries the message. An `interrupted` turn without `interruptedBy` ended for another reason, such as a stop request or a lost owner. Use the message ID and status for older entries. Read journals with a CLI at least as recent as their writer.

Session records and foreground dispatch and wait results include UTC `startedAt`, `finishedAt` and `timing`. Each turn's `firstOutputAt` is the earliest recorded assistant text or tool start, or null. Run timing includes the earliest turn output, elapsed milliseconds with any caller permission pending (`permissionWaitMs`), and the sum of queue delays for delivered follow-ups (`queueWaitMs`). The initial prompt contributes zero queue delay.

The session's `selection.confirmedAt` gives the time the current model and effort were confirmed. Repeated confirmations retain it. During resume, Taube omits the time until restoration succeeds and preserves the source time when both confirmed values match.

### Stream conversation deltas

This section is for programs that render a conversation live. Use `taube sessions turns ID --watch --deltas` for incremental NDJSON, which sends only what changed. Each line has a `type` and an integer `seq`. The first line has sequence 0. Expect each subsequent line to increment it by one, including another snapshot. Restart the command on a gap. Taube Monitor and clients that consume full snapshots can continue using plain `--watch`.

| Type | Fields and reader action |
|------|--------------------------|
| `snapshot` | Replace the entire state with the full snapshot on this line, excluding `type` and `seq`. Expect this first and accept it again at any time. |
| `turn` | Add the `turn` object with its `number`, `startedAt`, `prompt`, running `status` and optional `messageId`. Initialize `response` to an empty string, `omittedEvents` to 0, and `firstOutputAt`, `finishedAt` and `stopReason` to null. |
| `turn_update` | Merge `fields` into the turn numbered by `turn`. Updates can set `firstOutputAt` and `omittedEvents`. |
| `event` | Set the turn's event at `index` to `event`, replacing any previous value. A null `turn` addresses top-level `runEvents`. Create the array on first use. |
| `text` | Append `responseAppend` to the numbered turn's response. Append `append` to the text event at `index`. On creation the line supplies its `at` timestamp. For untimed text from a 0.4.x writer, `index` is null and only the response changes. Leave `events` absent until a timed text or activity event arrives. |
| `turn_end` | Set the numbered turn's `status`, `finishedAt` and `stopReason`. Copy `finalResponse`, `reportedModel` and `interruptedBy` when present. |
| `message` | Insert or replace `message` in queue order by `messageId`. It includes delivery `status`, nullable `turnNumber` and, when recorded, `prompt`, `queuedAt` and a discard `reason`. |
| `session` | Replace session metadata. Copy `available`, set `permissionPending` when present and delete it when omitted. Use `status` only for the stream lifecycle. A terminal status ends the stream. |

When a turn or run ends, project any pending permission in its events as `outcome: "cancelled"`, `decidedBy: "runner"`, with `decidedAt` equal to its `finishedAt` (possibly null). The stream sends the same indexed event replacement. On owner death, it also sends the interrupted turn and any changed message delivery states before the terminal session line.

### Watch jobs in Taube Monitor

Open [Taube Monitor](https://github.com/lorenzh/taube-monitor) to follow your sessions and inspect their conversations in a terminal. It shows local sessions and those of [eligible connected hosts](remote-hosts.md#follow-a-remote-session). The monitor can show jobs from one calling conversation. See [Read sessions by caller](#read-sessions-by-caller) for that scope.

```sh
npx @losoft/taube-monitor
```

Add `--demo` to try it with sample sessions. The monitor needs Node.js 22.13 or later.

## Stream contract

If you write a program that reads the JSON of `taube sessions watch` or `taube sessions turns`, this section tells you which types to use and what may change. For the workflow stream, see [Collect results](workflow.md#collect-results).

`@losoft/taube/contract` exports the types of the JSON that `taube sessions watch` and `taube sessions turns` print. A program that reads these streams can import the types instead of copying them.

```ts
import {
  contractVersion,
  sessionStatuses,
  type SessionEvent,
  type TurnDelta,
  type TurnsSnapshot,
} from "@losoft/taube/contract";
```

| Output | Type of one line |
|--------|------------------|
| `taube sessions watch` | `SessionEvent`: snapshots, status changes, and caller activity tagged with the session ID |
| `taube sessions turns ID`, also with `--watch` | `TurnsSnapshot`, whose turns hold `TurnEvent` entries |
| `taube sessions turns ID --watch --deltas` | `TurnDelta` |

The module also exports two values. `sessionStatuses` lists every session status. `contractVersion` is a number that rises with every breaking change to the contract. The contract has no parser: parse each line with `JSON.parse` and treat the result as the exported type.

The contract covers these two commands in JSON output. It does not cover text output, the results of `sessions list` and `sessions wait`, or the dispatch receipt.

Since 0.9.0, `SessionRecord.lastActivityAt` is an optional UTC ISO 8601 string with milliseconds, for example `2026-03-10T12:34:56.789Z`. It holds the greatest timestamp across this run’s accepted nonempty agent text, tool starts and changes to status or title, permission requests (`at`) and permission decisions (`decidedAt`). Setup, selection and usage updates, duplicate tool reports and omission counts leave it unchanged. It belongs to the session. Turn records and the caller event sequence (`eventWatermark`) are unchanged.

Since 0.9.0, `ContextWindow.cost` is an optional `ReportedCost`. Its `amount` is a finite nonnegative number, including zero. Its case-sensitive `currency` contains 1–16 Unicode letters or numbers, spaces, periods, underscores or hyphens, with no leading or trailing space. Taube ignores the entire update unless `used` and `size` are safe integers with `used >= 0` and `size > 0`.

Session status records and snapshots can carry the last progress, per-tool availability, and pending-question state. Those are projections of the committed session journal. Private briefs, question bodies, answer text and files stay in the scoped question and attachment commands. Pruning eligible sessions removes their caller history and managed files. A prune preview with `--all` can also report aged recordless caller stores when there is no session, lease, journal or retained workflow claim. Unknown ownership is retained.

An older `taube` binary omits fields that a later release introduced, so these fields are optional. Where the first release is known, the type's comment names it, for example `Since 0.7.0.` Treat an absent optional field as unknown, not as empty. Ignore fields that the types do not list, so that a reader keeps working when a later release adds one.

Caller activity adds `question_asked`, `question_answered`, `question_closed`, and `progress` to watch and turn streams. Public question events carry the question kind when recorded. Answer events expose timing, delivery route and whether the recommendation was applied. Authorized question history supplies the private question, answer, author and attachment metadata. Queued and delivered answer turns carry `answersQuestionId`. Turn deltas replace the question entry at its original index after settlement commits. Use the event’s session sequence to reconcile caller history and the delta envelope’s sequence to read that connection in order.

On watch reconnect, take the snapshot’s `eventWatermark` as its replay boundary. Deduplicate sequenced events by receiving host, session ID and sequence. Use a consistent local host identity for lines without a host. The same session ID and sequence on a different host identify a separate event. Skip unfamiliar event variants and continue reading known records. An unfamiliar sequenced event can account for a gap in the sequence of events your reader understands. Legacy events without a sequence have no durable deduplication key.

When a confirmed redirect cancels the question’s originating turn, an open question closes. A committed answer keeps its receipt. A discard or forced stop can prevent its queued follow-up from reaching the callee. If the original turn finishes before the interrupt takes effect, a pending question remains answerable and its deadline resumes.

### Stability of the contract

Removing or renaming a field, changing its type, making an optional field required, or removing a value from a union breaks readers. Before 1.0, such a change needs a pull request title with `!` and ships in a minor release, never in a patch release. It also raises `contractVersion`. Adding an optional field, a new line type or a new union value is not a breaking change, so write readers that skip values they do not know.

## Send a follow-up

`taube sessions send` queues another prompt on a running dispatch. A queued message waits for delivery on the same ACP session. See [Follow-ups and interrupts](follow-ups.md#send-a-follow-up).

### Interrupt the running turn

`taube sessions send --interrupt` cancels the running turn and runs the message next in the same run. A forced stop exits 2. See [Follow-ups and interrupts](follow-ups.md#interrupt-the-running-turn).

## Targets and launchers

These are the short names you can use instead of a registry ID.

| Alias | Registry ID |
| --- | --- |
| `codex` | `codex-acp` |
| `claude` | `claude-acp` |
| `grok` | `grok-build` |
| `copilot` | `github-copilot-cli` |
| `droid` | `factory-droid` |
| `qwen` | `qwen-code` |
| `amp` | `amp-acp` |
| `mistral` | `mistral-vibe` |

Dispatch and install accept registry IDs and aliases. Install hints use registry IDs. For Grok, run `taube install grok-build npx`. Target IDs match `^[a-z0-9][a-z0-9_-]*$`.

Taube resolves the ID you type in this order:

1. Use an exact full user overlay entry with `x-taube.argv`. If there is no match, check for an exact legacy `config.json` agent.
2. Resolve a registry alias, or use the supplied registry ID.
3. Look up the entry in the merged index. Precedence runs from user overlay to bundled overlay, official cache and bundled snapshot.
4. For an unknown ID, check the error for matching aliases or executable names and use the suggested registry ID.

Save user overrides in `registry.json` under `taube --print-home`, normally `~/.taube`. The file is an array of entries keyed by `id`. A partial entry patches an existing registry agent. A full entry adds an agent and must follow the ACP agent schema, including `id`, `name`, `version`, `description`, `distribution` and the schema’s license requirements. User fields override bundled fields, which override the official entry. Partial patches merge objects by field and replace arrays. A full pin supplies its own distribution. Local entries created with `--argv` use an empty distribution and supply their launcher through `x-taube.argv`. Taube-specific fields go under `x-taube`.

```json
[
  { "id": "codex-acp", "x-taube": { "profiles": ["codex-work", "codex"] } },
  {
    "id": "private-acp",
    "name": "Private ACP",
    "version": "1.0.0",
    "description": "Internal ACP adapter",
    "license_url": "https://example.com/license",
    "distribution": { "npx": { "package": "@example/private-acp@1.0.0" } },
    "x-taube": {
      "aliases": ["private"],
      "argv": ["/absolute/path/to/private-acp", "--stdio"]
    }
  }
]
```

Use a literal argument array for `x-taube.argv`. Its first entry must be an absolute executable path or a command on `PATH`. The short names `codex`, `claude` and `grok` are registry aliases. An overlay entry ID cannot match an alias. An exact `config.json` agent ID can shadow an alias. A configured `argv` takes precedence over worktree launcher profiles. Taube reserves `codex`, `claude`, `grok` and `grok-build` in user launcher settings. Invalid overlay entries with a valid ID show a `configError` in `taube surfaces`. If an overlay entry tries to use a reserved alias such as `codex`, the working surface shows the diagnostic in `overlayError`. File-level errors and entries without a usable ID appear in `registryWarning`.

Installed adapters appear in `taube surfaces`. Browse `taube surfaces --registry` for registry IDs. The usage errors for `taube adapters`, `taube adapters list` and `taube registry` point to both commands.

Run `taube registry add ID` to pin the current catalog entry in the user overlay and include it in local listings. Repeat it to refresh the pin. Run `taube registry remove ID` to remove a pin or local entry, including pins saved in older receipts. Any installed launcher stays active. `taube adapters add` accepts the same arguments as `taube registry add`.

When you pin a partial entry, Taube saves its distribution overrides under `x-taube.pinOverrides`. On refresh, Taube applies overrides to matching catalog distributions and platforms. A complete override can also supply its own distribution or platform. If a partial override needs a missing catalog entry, Taube keeps it for future refreshes. If all saved distribution overrides are inactive, Taube uses the catalog version.

For local `--cwd` and `--worktree` runs, a configured `x-taube.argv` supplies the launcher. Otherwise Taube checks `.acpxrc.json` in the working directory, then an install receipt, PATH and off-PATH user directories, then the registry distribution.

For `--repo` and `--repo-local`, Taube skips the fetched `.acpxrc.json` and reports `project_launcher_ignored` in `worktree.notes` when the file is present. Pass `--allow-project-launcher` only to run a reviewed adapter command from that ref. Approval does not make an untrusted repository safe. Use an isolated account. Older receivers that cannot enforce this policy reject the dispatch.

When no local launcher is available for an npm distribution, the first dispatch, auth check or model probe runs npm and writes a receipt under `~/.taube/adapters/ID`. Later launches execute the installed bin directly from the version directory. The install prints a short progress line on stderr. On Windows Taube uses `npx --yes --package SPEC -- BIN` with the registry arguments. For Python distributions Taube uses `uvx --from NAME==VERSION TOOL` with the registry arguments and requires uvx on PATH. Binary-only distributions require an explicit `taube install ID binary`.

If Taube cannot resolve a launcher, dispatch exits with an error before writing a session record. A launcher that resolves and then fails to spawn can leave a failed record.

Dispatch starts the installed adapter immediately. After startup, Taube checks for an update in the background at most once per target per day. A newer binary needs a matching archive SHA-256. An npm package needs matching npm registry integrity. A failed update leaves the current installation active. The next dispatch after a successful update uses the new version. Taube keeps old directories used by running or resumable sessions and removes unused versions during update checks. For an npx launcher, Taube only records the version check.

Run `taube install --update ID` to check immediately, or `taube install --update` to check all installed adapters. A catalog pin from `taube registry add ID` disables both updates. Repeat `taube registry add ID` to refresh the pin. Run `taube install ID npx` or `taube install ID binary` to install its selected distribution.

New session records store their resolved launcher so follow-ups continue with the same command and arguments after an update. Records without a launcher use the current target resolution. Taube keeps the historical `codex`, `claude` and `grok` IDs in records and auth caches.

`taube surfaces` keeps `targets[]` local. With configured hosts, `hosts[]` lists each name, description, labels, connection and probe status. A live approved connection or an explicit `hostPolicies.NAME.autoConnect` enables a three-second host-info probe. Each remote target includes its host, ID, availability, authentication state and check time. Unknown evidence from older receivers stays unknown. A failed or skipped probe leaves `targets` null and carries an `errorCode` and any available `fix`. Local results remain available.

Use `taube surfaces --all-hosts` to explicitly probe every destination. Use `taube surfaces --host NAME --full` for a single host’s full target details. The receiver never probes further hosts. The local modes `--caller`, `--registry` and `--models` exclude `--all-hosts`.

`taube surfaces --host local` (including `--full`) and `taube host-info` read local data only. They use registry entries of any age and fill missing IDs from the bundled snapshot. Set `TAUBE_REGISTRY_FILE` to use a local index instead. Discovery leaves the Taube home and caches untouched, even if they are missing. It never installs, repairs or starts an adapter. Explicit model probes can install and run adapters.

`surfaces --registry`, `registry add ID` and `install` can refresh the official index when the local `registry-v1.json` cache is missing or at least an hour old. A failed refresh produces a warning and uses the stale cache if available. The next refresh can run after five minutes. With `TAUBE_OFFLINE=1`, Taube skips registry refreshes. Installing an npm package can still require network access.

Taube detects registry launchers on PATH by the platform binary command, the npm package's default bin, or the uvx package's console script. After PATH, Taube checks `~/.<bin>/bin/<bin>` and `~/.local/bin/<bin>`, with an `.exe` suffix on Windows, followed by any absolute or `~/`-prefixed executable paths in `x-taube.paths`. These discoveries use `launcher.source: "path"` and `launcher.verified: false`. A standalone executable matched by its npm bin name is also unverified. If a PATH candidate fails ACP initialization, the error includes the path and the relevant `argv` override settings.

See [Surface discovery](discovery-notes.md#registry-and-installation) for shared executables, retired entries, prerequisite commands, and the `detectedFrom` field.

Discovery and dispatch read bundled npm bin maps, `cache/npm-bins.json` and installed package manifests. A catalog refresh can fetch missing maps by exact `package@version`. Without an exact map, Taube can verify an installed package from its manifest or find a standalone executable by a previously published name. POSIX npm can determine the executable from the pinned package during installation. In that case the listing shows `npm` as the pending command. Windows npx requires an unambiguous exact bin map and a usable runner. Configure literal `argv` to choose a different command or an explicit `latest` version.

Each target includes an `availability` value. After an update check, `lastUpdateCheckAt` gives the time of the last attempt and `latestVersion` gives the last version found. Both fields are absent before the first check. If a check fails, `lastUpdateError` contains its timestamp (`at`) and error message (`message`). The next foreground dispatch of that target prints the hint once on stderr, including after a detached dispatch, unless a terminal or `taube install --update` already showed the failure. The error stays visible in `surfaces` until a check succeeds. `registryVersion` is the current registry entry's version. `updateAvailable` gives the registry version when it is newer than the receipt. `installedVersion` appears when Taube knows the local version, for example from an npm manifest, a Python wheel or an install receipt.

| Availability | Meaning |
| --- | --- |
| `installed` | Taube found an executable local ACP launcher. |
| `npx` | Taube can install the pinned npm package on POSIX or run it with npx on Windows. |
| `uvx` | Taube can run the pinned Python package with uvx. |
| `install-required` | No runnable launch path resolved. Check `launchError` for missing tools, configuration errors or a missing platform variant. |

`available` is true for the first three values. A provider CLI such as `pi` can make a target visible, but availability requires a launch path for its ACP adapter. `installedOnlyEligible` also checks executable ownership where required in the inspected directory. A configured executable can itself download packages. These fields do not establish authentication or support for a workflow mode.

`launcher.source` is `managed` for a materialized npm install, `registry-install` for an explicit install, `path` for a detected executable, `npx` or `uvx` for runner launches, `worktree-override` or `user-config` for configured commands, and `unavailable` when no launcher has resolved.

For the effective launch method and native session mode IDs, see [Surface discovery](discovery-notes.md). Each `surfaces` entry includes the target ID, launcher profile, and launcher command. `launcher.onPath` reports whether that executable is on `PATH`. With `--models`, `effortOption` names the discovered effort setting when available, and `effortIds` lists its advertised values. Taube checks model IDs and effort values against the options the adapter advertises for the session. Trust `reportedModel` in a `dispatch` result for the concrete ID that produced the last attempted turn. For example, Claude Agent ACP 0.115.0 confirmed the option `opus` and reported `claude-opus-5-5` in usage metadata. For display, use `reportedModel ?? selection.confirmed.model ?? selection.requested.model`. Effort has no reported counterpart.

Foreground dispatch JSON, terminal session records and wait entries include `reportedModelSource`. A single distinct ID gives `adapter` and `reportedModel`. Missing evidence gives `unavailable`. Conflicting IDs give `ambiguous` and `reportedModels` with the first eight distinct IDs. Compare concrete models only when the source is `adapter`. Older terminal records derive their source from the presence of `reportedModel`. Running records omit the source. Failed and interrupted turns retain model evidence, so check `status` for success. `sessions turns` retains each turn’s single reported ID when available.

If an adapter receipt is malformed, the target entry reports `launcher.source` as `"unavailable"` and includes `configError` with a diagnostic such as `Invalid adapter registration for example-acp.` The listing still exits with code 0. With `--models`, the affected entry also includes `modelIds: null` and the same diagnostic in `modelError`.

To see which models each target advertises for a workspace, run:

```sh
npx @losoft/taube surfaces --models --cwd "$PWD"
```

With `--models`, Taube resolves the same launcher as dispatch, including first-use installation, and opens an ACP session to read its model options. To probe a single target, use `taube surfaces ID --models`. Model probes send no prompt and create no Taube dispatch record. Each adapter has up to 15 seconds after launcher resolution to report its models. The working directory and launcher overrides follow the same rules as for a dispatch. Copy an ID from the target’s `modelIds` array into `--model ID` when you dispatch. An empty array means the adapter advertised an empty list. If `modelIds` is `null`, check `modelError` for the reason. If the adapter exits before the session opens, `modelError` can show its exit status or signal. The other targets still return their results.

## Test with a local ACP adapter

The `taube-test-acp` executable echoes prompts or plays a scripted scenario. It uses no model, credentials or network. See [Test with a local ACP adapter](test-adapter.md).

## Authentication and permissions

`taube auth check TARGET` checks a target's login. By default Taube cancels ACP permission requests and fails the dispatch with `permission_required`. See [Authentication and permissions](permissions.md).

### Allow a tool or command up front

`--allow KIND` or `--allow execute:GLOB` grants a tool kind or a shell command before the run starts. See [Authentication and permissions](permissions.md#allow-a-tool-or-command-up-front).

### Answer a live permission request

With `--permission-mode caller`, the caller lists pending requests with `taube sessions permissions ID` and answers one with `taube sessions permission ID REQUEST_ID --option OPTION_ID` or `--cancel`. See [Authentication and permissions](permissions.md#answer-a-live-permission-request).

#### Review a delegated permission in Claude Code

The Claude Code plugin adds `/taube-permissions SESSION_ID` to review a request in a pane. See [Authentication and permissions](permissions.md#review-a-delegated-permission-in-claude-code).

## Configured targets

To dispatch to an adapter that isn't in the registry, register it under your own name. Use an absolute executable path or an executable in an absolute directory on PATH.

```sh
taube registry add lab --argv /path/to/adapter --stdio
```

Each word after the executable is passed as one literal argument, including empty strings. Use absolute paths for adapter scripts. Taube starts the adapter in the dispatch working directory. To remove the overlay entry, run `taube registry remove lab`.

The first registry add or remove copies eligible `config.json` entries from `agents[ID].argv` into `registry.json`. Existing overlay entries take precedence. Legacy IDs that collide with aliases stay readable from `config.json`. Taube keeps `config.json` and `adapters/ID/active.json` where older versions expect them. Removing a migrated overlay entry exposes the original config entry as a fallback.

`taube surfaces ID --models` queries the configured adapter and returns its model IDs, session mode IDs (`modeIds`), effort selector and values, session configuration options, initialization capabilities and command names from ACP session updates. When the initial response arrives before the command list, the probe waits up to another 250 ms for that notification. An empty array records an explicitly empty catalog. A missing or null field means the value was unavailable. ACP request errors include the adapter's error code and message.

A scoped resume uses the recorded launcher, even after an adapter update. For a record without a saved launcher, Taube resolves the target using the current configuration. The adapter loads the conversation through its advertised `session/load` or `session/resume` method.

## Local launcher override

Use this file to start a registry target with a different executable in one directory. For registry targets, Taube reads `.acpxrc.json` directly in the working directory set by `--cwd`. The first matching key in `agents` supplies the launcher. Taube checks the typed ID, then each `x-taube.profiles` key in order, then the registry ID. Agents with configured `argv` use that launcher. The first array item is the executable. The remaining items are arguments. Taube starts the executable directly, with no shell expansion.

```json
{
  "agents": {
    "grok-build": {
      "argv": ["/path/to/grok", "agent", "stdio"]
    }
  }
}
```

Taube accepts only the `argv` key in the selected launcher profile. Taube uses this file only for local launcher configuration. Global acpx configuration and acpx permission policies have no effect. On Windows, use a native executable or an interpreter as the override command. Run Taube in a directory you trust because its local configuration can run an executable.

## Output and exit status

By default, `taube dispatch` streams the answer as text to stdout. With `--output json`, it prints one JSON object at the end. Notices and errors go to stderr.

Taube sends the prompt as one ACP text block in `session/prompt`. For example, `taube dispatch claude --prompt-file task.md` and `taube dispatch claude < task.md` both send the full file contents. Taube preserves line breaks and sends text only. `--prompt` accepts a short instruction directly. The caller’s shell tool determines when the caller sees that output.

On a Codex follow-up, Taube separates recognized model-load warnings from the answer. Check stderr and the JSON `warnings` array, then verify the confirmed model in `selection`.

Taube buffers adapter stderr separately. If the adapter exits abnormally or the ACP exchange fails, a foreground dispatch can print the last 8 KiB of adapter stderr. Taube discards the buffer when it denies a permission request or interrupts the dispatch. An auth check prints buffered adapter stderr on probe failure. Set `TAUBE_DEBUG=1` to stream adapter stderr live during foreground dispatch and auth checks.

```sh
taube dispatch claude --prompt 'List the changed files.' --output json
```

With `--output json`, stdout contains one JSON object when the dispatch ends. For a registered run it includes `target`, `sessionId` (the Taube ID), `acpSessionId`, `status`, `exitCode`, `text`, `error`, `requestId`, and `selection`. Unnamed dispatches omit `requestId`. `text` contains the assistant’s streamed text. A completed run can also include `finalResponse`, the final assistant message. A failed or interrupted dispatch can include partial text. IDs are null until assigned, and `error` is null on success.

A caller error before registration returns `sessionId: null`, `status: "failed"`, `exitCode: 1`, empty `text`, an `error` message and an `errorCode` (see [caller errors](#identify-the-calling-conversation)). A CLI usage error, such as an unknown target or output format, is reported on stderr before a dispatch starts.

A classified dispatch failure includes `failure.code`. Taube also keeps the human-readable diagnostic. Older records and failures without a known class can omit `failure`.

| Code | Cause and optional details |
| --- | --- |
| `caller_required`, `caller_ambiguous`, `caller_conflict`, `caller_invalid` | Caller identification failed before registration. The legacy `errorCode` has the same value. |
| `prompt_empty` | The supplied instruction was blank. |
| `auth_required` | The ACP agent requires sign-in. SSH host preflight reports its own top-level `errorCode`. |
| `model_unavailable`, `effort_unavailable` | The adapter could not apply the requested `model` or `effort`. |
| `load_unsupported` | The adapter lacks native load or resume support for this continuation. |
| `adapter_launch_failed` | Taube could not start the adapter process. `errno` can identify the system error. |
| `adapter_exited` | The adapter exited abnormally. `exitCode` or `signal` identifies how it exited. |
| `transport_closed` | The ACP connection closed before the exchange finished. |
| `stop_reason` | The adapter ended the prompt early. `stopReason` gives the native reason, such as `cancelled` or `max_tokens`. |
| `permission_required`, `permission_rejected` | A tool request lacked permission or the caller rejected it. Tool details accompany the failure when available. |
| `mode_unavailable`, `mode_unconfirmed` | The requested session mode was unavailable or the adapter did not confirm it. |
| `queue_timeout`, `owner_lost`, `interrupt_timeout` | Queue admission timed out, the runner lost its record, or an interrupt required a forced stop. |

An ACP request failure can include its numeric `acpErrorCode`.

Some adapters put provider errors in the answer and report a complete turn. Taube then reports success, so read the answer too.

The exit status tells you how a command ended.

| Status | Meaning |
| --- | --- |
| `0` | The command succeeded. For `dispatch`, the adapter reported `end_turn`. |
| `1` | Taube rejected the request, the dispatch failed with `permission_required` or `permission_rejected`, or the adapter stopped early, for example at the token limit. |
| `2` | `sessions send --interrupt` ended in a forced stop (see [Interrupt the running turn](follow-ups.md#interrupt-the-running-turn)), or `workflow list`, `workflow show`, `workflow validate` or `workflow run` found an invalid workflow or input, or rejected an option or argument. |
| `130` | The dispatch was stopped by `sessions stop` or `SIGINT`, the adapter cancelled the turn on its own, the runner lost its session record (`owner_lost`), or an interrupt needed a forced stop (`interrupt_timeout`, as recorded in the session). |
| Other nonzero status | An adapter exited with an error or the process received another signal. Taube reports signal exits as `128` plus the signal number. |

For example, `--detach` belongs to `workflow run`. The command `taube workflow validate --detach` exits 2 and prints a JSON report with `ok: false` and `problems[0].rule: "usage"`. A workflow that fails validation also exits 2. Inspect `problems` to distinguish the causes. Failure to read the workflow discovery directory exits 1, as does a run that starts and then fails. An interrupted run exits 130.

If an initialized adapter exits with a nonzero status, Taube returns that exit code and keeps any dispatch failure message. If the adapter only disconnects, Taube reports its exit status in the message. If the adapter exits with a nonzero status after its prompt response ended the turn, the dispatch stays `completed` with exit code 0 and Taube writes a warning to stderr. Permission failures keep their own exit code and details.

If Taube reports an empty instruction, send a non-empty brief on stdin. If the adapter rejects a model or effort value, select a value it advertises. If a launcher fails to start, check `PATH` and the local launcher override. For a missing Codex or Claude adapter, run `taube install codex npx` or `taube install claude npx`.

## Remote hosts

> **Experimental** — Remote-host flags, JSON fields and configuration keys may change without a major version. For unattended use, authenticate with an SSH key loaded into an agent. For interactive authentication, run `taube hosts connect NAME` in a terminal.

This section is the reference for host commands, JSON fields and error codes. To set up a host and run your first job there, follow the [remote-host guide](remote-hosts.md#remote-hosts).

For [managed connections](remote-hosts.md#bind-a-command-to-an-open-connection), check the local capability and destination requirements first. The following key setup instructions apply to ordinary OpenSSH.

Use `taube hosts connect NAME --copy-key [KEY]` to install one existing public key on the destination. After a password or keyboard-interactive login, Taube can offer this in a terminal. Select a key if prompted, check the SSH alias and SHA256 fingerprint, and answer yes to confirm. Enter skips the copy. Without a terminal, only `--copy-key PATH.pub` authorizes installation. The setup runs in batch mode. Read `keySetup.status` in JSON to distinguish `verified`, `unverified`, `skipped` and `failed`. See [SSH key login](remote-hosts.md#ssh-key-login).

Use `taube hosts connect NAME --add-key` to ask OpenSSH to keep the key it uses in the effective SSH agent. In a terminal, Taube can ask for confirmation when an agent is reachable and no `AddKeysToAgent` policy applies. The default answer is no. In scripts, only `--add-key` requests this change. Existing SSH settings, including a key lifetime or an explicit refusal, take precedence. `--persist forever` affects only the SSH connection. A retained key alone never authorizes `--host auto`.

For an unavailable agent, check keychain on Linux or WSL, `UseKeychain` on macOS, or the OpenSSH Authentication Agent service on Windows. The connection stays open even when the agent fails. See [SSH agent status](remote-hosts.md#ssh-agent-status) for the JSON result and reconnect instructions.

Configure SSH hosts under `hosts.NAME` in `config.json`, list them with `taube hosts` and dispatch with `--host NAME` or `--host auto`. For remote discovery and session commands, pass the named host with `--host NAME`. See the [remote-host guide](remote-hosts.md#remote-hosts) for setup and placement.

For `--host auto`, approve a remote destination with `taube hosts connect NAME` for the lifetime of that connection, or allow new connections with `taube config set hostPolicies.NAME.autoConnect true`. Revoke that policy with `taube config unset hostPolicies.NAME.autoConnect`. A key in an SSH agent alone grants no permission. Selecting a host by name needs no automatic placement policy. A discovery probe never authorizes remote execution. Taube 0.7 preserves `hostPolicies` when writing configuration but does not enforce it. Upgrade every invoking CLI before relying on this restriction.

`taube hosts` probes the configured hosts and refreshes the SSH connection state on each call. `taube hosts --passive` uses local control checks and eligible cached local status. It runs no remote command but can sanitize or invalidate the local inventory cache. `--connected` implies passive mode and lists only remotes with an explicitly approved live master. You can combine the flags. An open connection can belong to a host without Taube, and a short-lived master from an ordinary probe leaves the connection state at `none`.

JSON inventory includes `schemaVersion: 1`, `checkedAt` and the local CLI's `capabilities.generationBoundSessions`. Each row includes `connection`, `connectionErrorCode`, `masterGeneration` and `probeStatus`. An unobserved passive row has `probeStatus: "not_probed"` and null status and error fields. Passive inventory leaves remote status unprobed. Check the capability before using `taube sessions list --host NAME --connected-only --master-generation GENERATION`. On a qualified runtime, use the generation from the approved, open connection. Unsupported runtimes return `admission_unsupported` with a null JSON fix. An expired or replaced connection returns `connection_lost`.

An SSH agent can keep an unlocked key available after a connection closes. Configure your platform’s keychain or agent to restore the desired key across logins. A password authenticates one connection and supplies no key for the agent to retain. Reconnect in a terminal if password login is required. An agent key alone never authorizes automatic placement.

The remote command runs without a login shell. Taube probes the login PATH separately and reuses the verified environment. Use `taube hosts check NAME [--json]` to find and verify a remote Taube launcher. An explicit command, including `["taube"]`, overrides discovery. With no command configured, Taube checks the managed install for the local version and then the login PATH. It excludes incidental npx cache launchers. The verified PATH is passed to the launcher, Node and adapters. Node managers that load only in interactive shells are invisible to this check. Set PATH in the login profile or configure `hosts.NAME.command`. The JSON result reports `host`, `connection`, `connectionErrorCode`, `masterGeneration`, `taube` with `status`, `command`, `version`, `protocolVersion`, `source` and `inspection`, as well as `node`, `platform`, `errorCode` and `fix`. The `source` is `configured`, `versioned` or `login-path`. The `inspection` is `read-only` for the shipped receiver entry, or `legacy` when the receiver lacks a verified read-only entry.

Run `taube auth check TARGET --host NAME` to refresh one installed adapter over SSH. A successful `hosts check` refreshes all locally installed, eligible adapters on the receiver, including when `hosts connect` reuses a connection and runs the check. If connect reports `admission_unsupported`, run `hosts check NAME` explicitly. Use `--skip-auth` on check or connect to skip the probes. The remote refresh starts at most two probes at once and gives the batch 30 seconds including launcher resolution. It never installs an adapter.

In JSON, `adapters` lists each checked target with `authenticated`, `authState`, `checkedAt`, `method` and `checkStatus`. A login rejection has `errorCode: "adapter_auth_required"`. A technical failure has `checkStatus: "failed"`, `errorCode: "auth_check_failed"` and the prior observation under `previous` when available. `hosts --json` also distinguishes `never_checked` from an inconclusive check (`ok` with `authState: "unknown"`). Only a successful check with `authenticated` or `not_required` satisfies the login requirement for [automatic placement](remote-hosts.md#choose-a-host).

`taube hosts connect` runs the check after opening or reusing the connection and includes the result under `check` in JSON. A failed check can leave the SSH connection open. Read the check separately from the transport status. Use `--no-check` to skip discovery entirely and return `check: null`. A failed recheck invalidates the previous launch environment. Run `taube hosts check NAME` to repair it after fixing the reported problem.

When the default launcher is missing, a terminal check shows the destination, exact local version, final directory and proposed npm command. The default reply is no. Use `--install` to authorize installation without prompting or `--no-install` to suppress the offer. Connect accepts the same flags when running its check. On [supported runtimes](remote-hosts.md#bind-a-command-to-an-open-connection), `hosts check NAME --connected-only --master-generation GENERATION` binds the check to an approved connection. Installation still requires separate consent. The CLI rejects `--install` together with `--no-check` or `--no-install`.

Installation needs Node 22.13+ and npm on the checked login PATH. It verifies the staged package before publishing to `~/.taube/cli/VERSION` and checks the published launcher again. JSON reports setup as `setup` with `method`, `status` and `errorCode` for check, and under `check.setup` for connect. The `status` is `skipped`, `installed`, `already_installed` or `failed`, with `node_missing`, `node_too_old`, `npm_missing`, `version_unavailable` or `install_failed` as the code. Explicit setup failures exit 1 and preserve an available SSH connection. Published versions remain on disk for running sessions, so disk use can grow with each installed version. Published version cleanup is tracked separately.

An explicit check can verify an older compatible launcher. In that case it reports `inspection: "legacy"` and its text line names the limitation. Automatic environment recovery and placement require the shipped read-only receiver entry, identified against the local bundle before invoking it, so `--host auto` skips a host with a legacy inspection. Commands you address to the host by name, including `taube hosts` and `taube dispatch --host NAME`, keep using the verified launcher. With an opaque wrapper or an unrecognized receiver build, run an explicit check to repair the launch environment for ordinary remote commands.

`taube hosts --json` keeps the diagnostic `error` and adds a stable `errorCode` and a nullable `fix` to each host. A command fix contains an `argv` array and `runOn` set to `local` or `host`. The text listing prints the fix command when one is available. Remote dispatch preflight failures with `--output json` report `sessionId: null`, `status: "failed"` and an `errorCode`.

| Code | Meaning and action |
|---|---|
| `auth_required`, `host_key_unknown` | Run `taube hosts connect NAME` locally in a terminal. |
| `host_key_changed` | Verify the fingerprint independently before accepting a new host key. |
| `host_key_verification_failed` | SSH rejected the host key without a confirmed cause. |
| `taube_missing` | Probe evidence confirms the default launcher is absent. With approval to install that version, run `taube hosts check NAME --install` locally. For an existing launcher, configure `hosts.NAME.command`. |
| `remote_command_failed` | Check the configured launcher in `hosts.NAME.command`. |
| `taube_failed` | The default launcher failed. Check the SSH diagnostic for startup errors. |
| `invalid_host_info` | The reply is invalid. Check for output such as a shell startup banner. |
| `incompatible_protocol` | Use a compatible Taube receiver. |
| `max_sessions_mismatch` | The configured and reported global session limits disagree. |
| `node_missing`, `node_too_old` | The login PATH has no usable Node. Put a supported Node on the login PATH. |
| `unsupported_remote_platform` | The host operating system is not supported for a host check. |
| `inspection_unsupported` | Read-only inspection could not be established. Run `taube hosts check NAME`; automatic placement keeps withholding a host whose check reports `inspection: "legacy"`. |
| `check_superseded`, `check_in_progress`, `launch_state_failed` | Another check changed, holds or could not publish the launch state. Run `taube hosts check NAME` again. |
| `timeout`, `unreachable` | The SSH probe expired or could not reach the host. |

Remote dispatch also uses `unknown_host` for an unconfigured name, `invalid_config` for a configuration read failure, `invalid_arguments` for rejected dispatch options, and `preflight_failed` for other preflight failures. Generation-bound session operations report `connection_lost` when their approved connection is unavailable, or `admission_unsupported` when the runtime cannot bind the operation.

`adapter_missing` is reported on the affected entry in `status.adapters` when the receiver reports that its launcher is unavailable. The fix gives the receiver's install command when it has a known distribution. Older receivers may report only boolean availability, which is displayed as received. Other adapters on the same host can still run, and the receiver checks for project-local launchers in the requested worktree or directory.

On a master opened with `taube hosts connect`, a refused session channel reports `ssh_channel_refused`. A lost or replaced binding reports `connection_lost`. The operation ends on that transport failure. For `ssh_channel_refused`, host discovery and dispatch preflight JSON include a `fix` with a guidance `message` and `command: null`. For `connection_lost`, the fix is null.

[Installation](installation.md) · [Getting started](getting-started.md) · [Concepts](concepts.md) · [Troubleshooting](troubleshooting.md)

## Workflows

A workflow is a JSON file with steps that send prompts to agents. The [workflow reference](workflow.md) explains the format and has examples. This section covers the commands.

`taube workflow list` lists effective definitions. `taube workflow show NAME` includes sources, settings and step selections. Both accept `--output text|json` or `--json`. See [Discover definitions](workflow.md#discover-definitions) for examples.

`taube workflow validate (FILE | NAME | -) [--input NAME=VALUE ...] [--set KEY=VALUE ...] [--cwd DIR] [--worktree] [--accept-edits] [--permission-mode deny|caller]` checks a version-1 JSON workflow. A bare identifier such as `audit` reads `.taube/workflows/audit.json` under the invocation’s Git project root, or its invocation directory outside Git. A missing entry falls back to the effective Taube home’s `workflows/audit.json`. An argument containing `/` or ending in `.json` selects a file path. Relative paths and launcher overrides use `--cwd`. Use `-` to read stdin. Supply each input at most once. Validation allows missing required inputs. Validation and execution both require values for required dispatch settings. Use `--set KEY=VALUE` to override a declared default.

The npm package ships `schemas/workflow-v1.json`. Write steps in execution order. On a prompt with `continue`, use [`followUpPrompt`](workflow.md#conversation-ownership) to send a focused update when Taube confirms the conversation was inherited. Keep the complete opening brief in `prompt`. Use JSONata variables such as `$inputs.issue` and `$review` to read declared inputs and earlier steps. A prompt accepts text or lines with `${expression}` placeholders. Write `$${` for a literal opening delimiter. Move placeholder comments and regular expressions containing quotes or braces into a transform.

Validation prints one JSON document. Exit 0 indicates success. Exit 2 includes problems with a path, rule and suggested correction. The dispatch bound includes spreads, loop maxima, retries and schema corrections. A warning identifies a bound above the dispatch budget. Validation checks installed launchers offline. Read-only steps require an explicitly mapped launcher. Eligibility must be checked again at dispatch in its effective working directory.

Try a transform with `taube workflow eval EXPRESSION [--values FILE]`. Supply a JSON object of variable bindings, for example `{"score":4}` for `$score + 1`. The command prints the JSON value, including `null`. An empty result, timeout or oversized value produces an error under the same rules as a transform.

Run a validated workflow with `taube workflow run (FILE | NAME | -) [--input NAME=VALUE ...] [--set KEY=VALUE ...] [--cwd DIR] [--worktree] [--accept-edits] [--detach] [--permission-mode deny|caller] [--stub [FILE]] [--caller-harness NAME --caller-session-id ID]`. Every run, including a stub, needs a [caller](#identify-the-calling-conversation). In a plain shell, follow the [shell examples](workflow.md#validate-and-run). Caller permission mode requires `--detach` on run only. Use `-` for stdin. Run requires all declared inputs. A stub file maps step IDs to JSON values reused on every element and round. Without a file, stubs use a schema-matching value or fixed text. Stub runs perform zero dispatches.

To override individual replies, supply both maps in a versioned stub file:

```json
{"$stubVersion":1,"byPath":{"rounds#2.review[0]":{"approved":true}},"byStep":{"review":{"approved":false}}}
```

Exact paths override step replies, then the schema or text default applies. Rounds count from one and spread elements from zero. Use `/` to enter generated workflows. Taube checks their keys when it validates the generated definitions and reports unresolved keys before success. Only `$stubVersion` selects this format. In a simple stub file, `version`, `byPath` and `byStep` are ordinary step IDs.

Set `maxItems` on a spread to narrow its runtime width and worst-case dispatch cost. Omission uses `limits.maxSpread`. Supply an integer from zero through that run limit. Zero permits only an empty spread and contributes zero dispatch cost. An empty spread still fails a positive `minOk`. Validation rejects a declaration above the run limit. If the actual width exceeds the declared cap, the run fails before starting any element.

Use `--worktree` to keep the run in a separate checkout from the current commit. The result gives its path and branch. With `--accept-edits` or caller permissions, a spread that can write requires `"worktree": true` or `"worktree": "shared"`. Use the same flags for validation. The first choice requires a run checkout and gives each element a branch from one snapshot of that checkout. The second lets elements write concurrently in the same directory. Isolated element results include their path and branch. Taube keeps the branches for the caller.

Run agent steps from a detected caller conversation. Agent steps use local installed launchers and clear configured tool allowances on every turn. By default they require a confirmed safe off mode. With `--accept-edits`, writable steps request the adapter’s edit mode. Codex workspace-write also permits sandboxed shell commands. A `readOnly` step requires safe off even when continuing an editing conversation. An unmapped launcher cannot confirm safe off.

A schema step checks the final JSON value and requests corrections in the same conversation. A spread returns input-ordered `ok` and `errors` lists and requires all elements to succeed unless you set `minOk`. A loop returns `count`, `done`, and the final round’s values in `last`. Inspect the single JSON result for the run ID, status, output and dispatch totals.

Use `repeat.state` with `init` and `next` expressions that return objects. Each round reads the previous `$state`. After the body, `next` replaces it and must retain every initial key. Then `until` reads the new state. Nested loops inherit the nearest state unless they initialize their own. Read the final state from the loop value.

A `workflow` expression returns an object with `steps` and optional `output`. Taube validates it before running any child. Children can read outer values and call outer defines. They share run limits and can use only targets declared in the file. Continuations stay inside the generated workflow. Dynamic workflows nest two levels and default to read-only. Set `readOnly: false` on each enclosing workflow step to pass down edit mode or caller permissions granted at launch.

The dispatch budget counts every admitted attempt, including retries, corrections and follow-ups. A retry requires a terminal dispatch result reporting an undelivered prompt and a transient launch, exit, transport or queue timeout failure. A dispatch timeout fails its spread element. A run-wide limit stops the run and reports the limit name and step path.

SIGINT, SIGTERM and SIGHUP interrupt the workflow. A second interrupt or a ten-second shutdown deadline forces child termination. The CLI prints one result after cleanup and exits with 0 for completion, 1 for failure, 2 for invalid input or 130 for interruption.

Workflow runs retain the workflow, resolved inputs, prompts, replies and values under `workflows/RUN` in the resolved Taube home. Run directories use mode 0700 and files use mode 0600. The run ID starts stderr progress and running workflows print a heartbeat every 30 seconds.

Use `taube workflow run FILE --detach` to receive `{runId,status:"running",journal}` after registration. Add `--permission-mode caller` only when you can supervise live requests. The workflow continues when the calling process exits. Collect its current epoch’s result with `taube workflow wait RUN`, or interrupt it with `taube workflow stop RUN`.

`taube workflow wait RUN` returns the terminal `status` and available `output` or `error`. A follow-up answer continues its originating step. The final correlated reply determines the result. A delivered answer without a completed correlated reply fails the step with `correlated_reply_missing`. Unresolved answer delivery fails with `correlated_delivery_unresolved`.

A read-only waiter verifies the published result against the journal. If it returns `observation_failed`, the outcome is unverified. Retry the wait with write access to the same workflow store so Taube can repair a missing result.

[Supervise detached runs](workflow.md#supervise-detached-workflows) from the initiating caller. Alongside completion and any [decision wait](#collect-a-workflow-decision), run `taube workflow questions RUN --wait` and, for `--permission-mode caller`, `taube workflow permissions RUN --wait --include-action`. Repeat the live waits after answering or after an empty 15-second timeout while the run is active.

- Answer a step question with `taube sessions answer SESSION --dispatcher RUN --question-id QID --text TEXT` for text or another [offered answer form](#answer-a-callee-question).
- For execute requests, verify `inspection: "complete"`, the command and its directory. Choose an authorized option with `taube sessions permission SESSION REQUEST --dispatcher RUN --option OPTION`. Replace the option with `--cancel` for incomplete actions. Read-only steps retain deny mode.
- For `permission_channel_unavailable`, retry on the runner host with the same Taube home and loopback access before the request expires. Permission requests expire after 60 seconds.

`taube workflow continue RUN` continues a failed or interrupted run using its saved inputs, completed values, worktrees and remaining budget. A delivered step resumes its verified native conversation to finish the work or correct its reply. The command reports unresolved delivery and permanent failures before starting an epoch. A run whose engine died can continue after Taube verifies the owner identity. Unknown ownership blocks takeover, including on platforms without Linux process identity. Resolve pending permissions as the initiating caller and let surviving children finish, or stop them, before retrying. Taube can finish from recorded values without sending another prompt. Completed runs, including spreads that met `minOk`, are final. A missing result file can be reconstructed for the same terminal epoch.

### Watch workflow runs

Follow workflow runs as a stream of JSON lines. `taube workflow watch [--once] [--mine | --dispatcher ID | --all]` emits version-1 NDJSON. The first `snapshot` lists matching runs, newest first. A changed run produces a `run` line and removal of its directory produces `removed`. Use `--once` to exit after the snapshot. The default and `--mine` select the launching dispatcher. Each run also identifies its own dispatcher (the run ID) and its caller.

Add `--id RUN` to receive a `tree` of pending and executed steps with its `throughSeq` watermark, followed by a `run` summary since 0.9.0. The stream replays journal events in sequence order and then follows live events and summary changes. Each `event` line carries the public discriminator in `event.type`. An `opaque` event carries the original journal discriminator in `event.data.sourceType`. Display replayed events through the watermark in the journal. Apply only higher sequence numbers to the tree. Reconnect for a fresh tree. A terminal run emits its final `run` summary immediately before `end` and exits.

`@losoft/taube/contract` exports `workflowStreamVersion` and `WorkflowStreamLine`. Check the version first. Treat unsupported major versions as incompatible and skip unknown line types and fields within version 1. Public events describe inputs, items and results by name, type, count or size where applicable. Read prompts and replies through scoped session turns. Workflow sessions carry optional `workflow: {runId, step}`. Engine turns name the step issuing the turn, and manual follow-ups retain their source binding.

Use `taube workflow status RUN --values` for step values by path. Without a run ID, status lists the newest 50 runs of the launching dispatcher. Set a positive `--limit N` to change the count. Select one of `--mine`, `--dispatcher ID` and `--all`. An unresolved dispatcher requires an explicit ID or `--all`.

`taube workflow journal RUN --tail N` prints the last N events in sequence order. Omit the tail to read the complete journal. If the result error ends with `[terminal diagnostic truncated]`, the journal reached its size budget for that message. Check the failed step’s earlier events for the full diagnostic. `taube workflow stop RUN` requests interruption through the verified control channel. For a known dead engine, stop cleans up its sessions. An unknown owner prevents stop. Dead-engine detection on non-Linux platforms is unverified.

Add `--epoch N` to bind the stop to the epoch you observed, for example the `epoch` of `taube workflow status RUN` or the `journalEpoch` of a watch summary. A client that keeps a list or detail view open while an operator confirms the stop binds the confirmation to that view. When the run has reached another epoch, stop refuses with `{"stopping":false,"stale":true,"epoch":N}` and names the epoch the run reached; it contacts no control channel of the successor epoch and stops none of its sessions. Taube also checks the condition again under the writer lock, so a continuation between your observation and the cleanup of a dead engine's children refuses as well. Inspect the new epoch and confirm it should stop before issuing another stop. An accepted stop prints `{"stopping":true}` and an already terminal epoch prints `{"stopping":false}` without `stale`. All three exit with 0. Omit `--epoch` to keep the unconditional behavior of earlier versions.

### Collect a workflow decision

A workflow can end with a question for the user. Have its `output` expression produce an object like this one. Use the exact path of an executed step and a nonempty question.

```json
{"status":"needs_decision","decision":{"step":"review","question":"Which release should receive this change?"}}
```

As the initiating caller, keep `taube workflow decision RUN --wait` active alongside completion and any live request waits. This blocking command returns at completion, including after a detached run. A completed engine status can carry a pending decision. A normal result returns `decision: null`. A disconnected waiter can run the same command later. It returns the same ID, step and question until acknowledged. There is no background notification to an idle harness.

Show the user the run ID, step and question. Save the answer as the corresponding input to the next run, then use `taube workflow decision RUN --ack ID` with the returned `decision.id`. Only the first acknowledgement reports `acknowledged: true`. The original result remains available through `taube workflow wait RUN`. An answer grants no tool access. Handle pending tool permissions separately with `taube workflow permissions RUN --wait`.

## Managed Git repositories

The `--repo` and `--repo-local` transfers and `taube repositories` are [**Experimental**](remote-hosts.md#remote-hosts). These sections cover their Git access, results and transfers. Setup profiles also work with a local `--worktree`.

### Check repository access

Find out before a dispatch whether the machine can fetch and push. Use `taube repositories check URL --ref REF [--host NAME] [--json]` to test the receiver’s Git access. Omitting the host checks the local machine. The caller's SSH login to the receiver is separate from the receiver's login to the Git server. `hosts check` inspects the launcher and environment. A repository check fetches the requested commit and runs `git push --dry-run --porcelain` against a fresh run branch. It may fill the cache and creates no upstream ref, worktree or session. The receiver reports its own Git identity as `configured`, `missing` or `unknown`. Missing identity never blocks dispatch.

URL-backed dispatch runs this check on the selected host before starting the adapter. Automatic placement keeps the chosen host on repository errors. A dry run reports `pushCheck: "dry_run_passed"` when Git accepts the probe. Server hooks, branch protection, quotas and later permission changes can still block delivery. Older receivers report `unsupported` on dispatch and `host_too_old` on an explicit check. For `repo_auth_failed`, check the receiver’s Git credentials. For `repo_ref_not_found`, verify the ref exists upstream. For `repo_fetch_failed` or `repo_push_preflight_failed`, check access from the receiver and review the sanitized error.

### Worktree setup profiles

A setup profile is a command that prepares a new worktree, for example by installing dependencies. After reviewing and approving the command, define a named profile on the machine that runs the adapter with
`taube config set setupProfiles.install '{"argv":["bun","install","--frozen-lockfile","--ignore-scripts"],"timeoutMs":300000,"env":{"CI":"1"}}'`.
Run `taube dispatch TARGET --worktree --setup install --prompt TEXT`. For a named host, define the profile on that host. Host info lists only its name. Automatic placement is unavailable with setup.

Each fresh worktree runs its profile once after admission and before adapter startup. A failed setup prevents startup. Check `setup.status`, `setup.exitCode` and `setup.errorCode` in the session record. The process receives a filtered PATH and the configured environment. Its private log in `~/.taube/setup-logs/SESSION_ID.log` holds up to 1 MiB and is pruned with the session. The default timeout is five minutes. Follow-ups retain the setup record.

A profile provides no sandbox. Lifecycle scripts, Git filters and project launchers can execute code with the account's rights even under deny. Use an isolated account for untrusted repositories. Prefer `--ignore-scripts` when possible. Install the tool separately on the executing machine.

### Repository results

After a run with `--repo URL`, you can check whether its branch arrived upstream and retry the push without the agent. A URL-backed run records the redacted destination in `worktree.repository`. Each runner pins its commit as `refs/taube/results/ID`, including partial results after an interruption or failure. A completed run pushes its branch even without a new commit. Resume and follow-ups keep the branch and destination. Queued prompts only push at the end of the run. Uncommitted files stay on the receiver.

Check `worktree.delivery` after completion. A failed automatic push makes a foreground dispatch exit unsuccessfully while preserving the agent outcome. For detached jobs inspect delivery on the wait record. If the run stalls in the final push, use `taube sessions stop ID --host NAME` and wait again. A completed session can have failed delivery with `repo_push_failed`.

Review the pinned `oid` and any `partial` flag before authorizing publication. For `repo_push_rejected`, `repo_push_conflict` or `repo_push_failed`, fix the hook, divergent history or access first, then run `taube sessions push ID --host NAME`. If the upstream tip already contains the pinned commit, Taube counts the push as delivered. For `repo_result_head_changed`, inspect `headOid` before retrying. An explicit retry publishes the pinned commit, including a partial result. Older records without a stored destination remain resumable and never infer a destination from a path.

### Transfer an unpushed commit

Send a commit to a host without pushing it first. `taube dispatch TARGET --host NAME --repo-local DIR --request-id NAME --prompt TEXT` resolves HEAD in the caller's repository. Use `--ref REF` for another commit and `--detach` for a background session. This experimental feature requires a single positional target, a named receiver and a complete source history. Shallow and partial clones fail with `repo_source_incomplete`. Choose a trusted account because it receives the committed history. Keep the same request ID and inputs on retry. If omitted, Taube prints the generated ID on stderr.

Staged, unstaged, ignored and untracked files and stashes stay local. The receiver caches the history without an origin. Submodule repositories and Git LFS objects are excluded. A new commit can reuse the previous upload. Each run has its own result ref, including a saved partial result when available.

After waiting, run `taube sessions fetch ID --host NAME --into DIR --json`. Pass the original `--dispatcher ID` if needed. If the acknowledgement is lost, repeat the fetch to record delivery on the receiver. The destination defaults to the current directory and must contain the base commit in the same Git object format. The result contains `host`, `sessionId`, `oid` and `localRef`. Repeating a fetch of the same commit is safe. A conflicting local ref stops the fetch. Inspect the ref before merging it with `git merge refs/taube/results/ID`. Fetch leaves the branch, index and working files alone.

## Repository inventory

Managed runs keep a Git cache on the machine that runs them.
Run `taube repositories list [--host NAME] [--json]` for a fresh inventory of
the receiver's managed caches. The default is the local machine. The JSON
report includes the cache ID, generation, preparation and transfer holds,
registered worktrees, sessions, delivery status and retained tips. An orphan
has no matching session. The command leaves repositories and claims unchanged.

Sizes estimate logical file bytes including ignored files, counting hard links
once and skipping symlink targets. A foreign mount or an incomplete scan
leaves the estimate unknown. Measurements are cached outside the repositories.
`taube hosts --json` reads the last measurement as `status.repositoryDetails`
without scanning. A null size is unknown. A missing details field indicates an
older host. `status.repositories` remains a list of redacted URL strings.

### Removing one repository

Use `taube repositories prune --id CACHE_ID [--host NAME] [--json]` to preview
a single cache from the inventory. Add `--apply` to recheck the cache under
the receiver lock and remove it. A blocked preview succeeds with
`action: "kept"`. A blocked apply reports `repo_prune_blocked` and exits 1.

Claims, active sessions from any dispatcher, registered or orphaned worktrees
and results without delivery evidence keep the cache. Use `sessions prune`
to handle individual worktrees. A worktree with commits retains the reason
`commits` in age-based pruning. Removing it by ID and discarding commits
requires explicit consent. Repository pruning never changes upstream refs.

Removal first moves one verified generation into private storage. Repeat the
command after an interruption to clean up that generation. A replacement at
the original path survives recovery. A cache that has already gone returns
`absent`. Reinspect after `repo_generation_changed` or `repo_prune_failed`.
