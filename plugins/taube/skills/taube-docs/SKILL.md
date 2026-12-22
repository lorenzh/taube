---
name: taube-docs
description: Taube help and offline CLI, plugin, and session documentation. Use when someone asks about Taube, asks how Taube works or how to install or use it, asks what a command, flag, alias, session ID, ACP session, turn, resume, or error means, or asks how to start or collect without requesting the action. German examples include „Wie funktioniert Taube?“ and „Was ist der Unterschied zwischen Session und Turn?“
---

# Taube documentation

When the user wants an action, use `taube-dispatch` to start or collect jobs, `taube-orchestrating` to coordinate parallel agents, `taube-cross-family-review` for independent reviews and `taube-workflow` to author workflows.

**Open the relevant bundled guide before answering a Taube question.**

Use the paths relative to this file. The guides work without a checkout or an installed CLI. For a question about local behavior, compare the guide with the installed command's help.

| Question | Guide |
| --- | --- |
| How do I get from installation to a first dispatch and its result? | [Getting started](references/getting-started.md) |
| What do session, run, turn, dispatcher, caller, request ID, alias, target, adapter, surface and group mean? | [Concepts](references/concepts.md) |
| How do I find work across dispatchers or interpret an empty list? | [Read sessions by caller](references/concepts.md#read-sessions-by-caller) |
| How do I install the CLI, a host plugin, or a standalone skill? | [Installation](references/installation.md) |
| What commands, flags, scopes, output fields, and exit codes does Taube support? | [CLI reference](references/cli.md) |
| How do I check a login, allow a tool or command, or answer a permission request? | [Authentication and permissions](references/permissions.md) |
| Which modes fit my job? How do I handle questions, progress or attachments? | [Mode selection](references/permissions.md#choose-a-session-mode-and-a-permission-mode) · [Caller tools](references/permissions.md#answer-a-caller-question) |
| How do I connect a local HTTP, SSE or stdio server? | [External MCP servers](references/configuration.md#connect-external-mcp-servers) |
| How do I run jobs in the background, send one brief to a group, or wait and collect results? | [Parallel jobs and groups](references/parallel-jobs.md) |
| How do I recover a detached receipt or check activity and cost? | [Receipt replay](references/parallel-jobs.md#recover-a-lost-receipt) · [Running jobs](references/parallel-jobs.md#inspect-a-running-job) |
| How do I set up a worktree or prune old runs? | [Local worktrees](references/parallel-jobs.md#isolate-a-job-in-a-local-worktree) · [Pruning](references/parallel-jobs.md#prune-sessions-and-workflows) |
| How do I write, validate, stub and run a workflow? | [Workflow reference](references/workflow.md) |
| How do I find a named workflow or handle a detached run’s decisions? | [Discovery](references/workflow.md#discover-definitions) · [Detached supervision](references/workflow.md#supervise-detached-workflows) |
| How do I read incremental replies, compact context or stop a job? | [Live turns](references/follow-ups.md#follow-live-turns) · [Compact or stop](references/follow-ups.md#compact-or-stop-a-session) |
| How do I send another prompt to a conversation or a running job? | [Follow-ups and interrupts](references/follow-ups.md) |
| How do I redirect a running agent without losing its context? | [Interrupt the running turn](references/follow-ups.md#interrupt-the-running-turn) |
| How do I resume a completed run or continue a failed or interrupted one? | [Native session follow-ups](references/resume.md) |
| How do I set a default model, effort, permission mode or output, use `taube config`, or limit parallel sessions? | [Configuration](references/configuration.md) |
| How do I run jobs on another machine over SSH, or what do `--host` and `taube hosts` do? | [Remote hosts](references/remote-hosts.md) (**Experimental**) |
| How do I verify a launcher or configure SSH keys? | [Connect and check](references/remote-hosts.md#connect-and-check-a-host) · [Public key login](references/remote-hosts.md#ssh-key-login) · [SSH agent](references/remote-hosts.md#ssh-agent-status) |
| Which hosts can run a job? How do I require a specific open connection? | [Inventory](references/remote-hosts.md#inspect-hosts-and-adapters) · [Placement](references/remote-hosts.md#choose-a-host) · [Connection binding](references/remote-hosts.md#bind-a-command-to-an-open-connection) |
| Should I use an existing checkout, transfer history or publish a branch? | [Checkout choices](references/remote-hosts.md#choose-a-checkout) · [Local transfer](references/remote-hosts.md#send-an-unpushed-commit) · [Branch delivery](references/remote-hosts.md#deliver-a-branch) |
| How do I recover a lost remote receipt or release a route? | [Remote recovery](references/remote-hosts.md#recover-a-lost-receipt) · [Follow a remote session](references/remote-hosts.md#follow-a-remote-session) |
| How do I inspect and remove a receiver cache? | [Receiver cleanup](references/remote-hosts.md#clean-up-receiver-storage) |
| How do I find launchers, models, and authentication status? | [Surface discovery](references/discovery-notes.md) · [Local overrides](references/discovery-notes.md#configure-a-local-launcher) |
| How do I register a launcher, pin a version or update an adapter? | [Registry management](references/discovery-notes.md#registry-and-installation) · [Adapter updates](references/discovery-notes.md#update-an-installed-adapter) |
| How do I test a dispatch without a model or credentials? | [Local test adapter](references/test-adapter.md) · [Script caller tools](references/test-adapter.md#script-caller-tools) |
| What does an error message or failure code mean, and what fixes it? | [Troubleshooting](references/troubleshooting.md) |

[**Experimental**](references/remote-hosts.md#remote-hosts). Choose remote execution only when the user explicitly requests it. Report failures as failures of the experimental remote-host feature. Use the receipt’s `host` for subsequent operations and keep follow-ups on that host.

## Which ID goes where?

- A **Taube session ID** identifies one run. Listings call it `id`. Receipts and foreground results call it `sessionId`. Use this value for a positional `ID`. A remote run's ID belongs to its host: pass the receipt's `host` as `--host NAME` with it.
- A **request ID** is an optional name the caller chose for a job. Pass it with `--request-id NAME` in the original dispatcher scope.
- An **ACP session ID** (`acpSessionId`) identifies the adapter’s native conversation. Taube reads it from the selected run when loading that conversation.
- A **dispatcher ID** groups jobs and scopes request IDs. Use `--dispatcher ID` to select that scope. A **caller identity** records the harness and conversation that invoked a dispatch, resume, or continue. A **message ID** identifies one queued message in the turn history.

- A **queued session** waits for an adapter slot. Use `maxSessions` and `maxSessionsPerTarget` to limit parallel sessions. Set `queueTimeoutMs` or pass `--queue-timeout-ms MS` to bound the wait.
- A **queued message** waits for delivery to an existing running adapter.

Try dispatch, resume, and continue without caller flags. If Taube returns `caller_required` or `caller_ambiguous`, supply the calling harness and its actual conversation ID with `--caller-harness NAME --caller-session-id ID`. Use a stable job ID in automation without conversations. See [caller and dispatcher rules](references/cli.md#identify-the-calling-conversation).

Use the same pair with `sessions list`, `sessions turns` or `sessions wait` to query saved work for a specific conversation across dispatchers. See [read sessions by caller](references/concepts.md#read-sessions-by-caller).

For a failed or interrupted run, read the saved `error` in `sessions list`, `sessions wait`, or `sessions watch` when present. See [Concepts](references/concepts.md) for how these terms relate and [Troubleshooting](references/troubleshooting.md) for failure codes.

## Which follow-up command applies?

For a new prompt in an existing conversation, see [dispatch by Taube ID or alias](references/follow-ups.md#send-a-prompt-to-an-existing-conversation). Use `sessions turns --alias NAME` to check delivery after an alias follow-up. The `wait`, `watch`, `send`, and `stop` commands also accept `--alias NAME`. A turn is one prompt and its response. A Taube run has its own journal, and a resume starts a new run in the same ACP conversation.

Use the explicit session commands when the caller wants a specific operation.

| Source status | Command | What happens |
| --- | --- | --- |
| Queued session | `taube sessions wait ID` or `taube sessions stop ID` | Wait for completion or interrupt before adapter startup. |
| `running` | `taube sessions send ID --prompt TEXT` | Queues another turn on the same runner. Match the receipt’s `messageId` in `sessions turns ID` to check delivery. |
| `running`, change course now | `taube sessions send ID --interrupt --prompt TEXT` | Cancels the running turn and starts the message as the next turn of the same run. |
| `completed` | `taube sessions resume ID --prompt TEXT` | Loads the native conversation for a new instruction. |
| `failed`, `interrupted` | `taube sessions continue ID` | Loads the native conversation to check partial work and finish the task. An optional prompt replaces that instruction. |

Resume and continue need a recorded ACP session ID and an adapter that can load it. Keep the new Taube ID for the next follow-up.

## Check the local CLI

`taube auth check <target>` checks authentication over ACP without sending a prompt. The ACP probe has a 30-second deadline after launcher resolution. A first-use adapter install can take longer. A session that opens without confirming login results in `authenticated: null`, a note on stderr and exit code 0.

Use `command -v taube` and `taube --version` to identify a local install. Check the command and flags in `taube --help`. For example, a development symlink reporting 0.1.7 can support `sessions wait --any --include-result` yet lack `sessions continue`. If a command or flag is missing, check `npx --yes @losoft/taube@latest --help` when npm is available. For an offline question, describe the feature from the bundled guide and identify any local limitation.

Use the original Taube home for follow-ups. For a custom store, use its absolute path in `LOSOFT_TAUBE_HOME`. Run `taube --print-home` to check the resolved path.
