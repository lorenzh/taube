---
name: taube-dispatch
description: Start Taube jobs, send follow-ups, monitor permissions and collect results from existing runs. Use when asked to dispatch or resume a job, check finished or pending jobs, wait for the next result, or when orchestrating-agents or orchestrate-agents starts. German examples include „mit Taube starten“, „Taube-Ergebnisse einsammeln“ and „Was haben die Taube-Agenten geliefert?“.
---

# Dispatch jobs and collect results with Taube

For existing jobs, go straight to [Collect existing jobs](#collect-existing-jobs). For parallel planning and integration use [taube-orchestrating](../taube-orchestrating/SKILL.md). For CLI flags, scope and errors use [taube-docs](../taube-docs/SKILL.md).

**Before sending a prompt, check the installed Taube CLI and use the target or existing conversation the caller selected.**

## Find a playbook

| What the user wants | Start here |
| --- | --- |
| Get findings from one person | [Investigate one question](#investigate-one-question) |
| Work on independent pieces at once | [Work in parallel](../taube-orchestrating/SKILL.md#work-in-parallel) |
| Get a change and an independent check | [Implement and verify](../taube-orchestrating/SKILL.md#implement-and-verify) |
| Compare opinions and make a decision | [Compare independent opinions](../taube-orchestrating/SKILL.md#compare-independent-opinions) |
| Do the same job again later | [Save a reusable workflow](../taube-workflow/SKILL.md#save-a-reusable-workflow) |

## Investigate one question

> “Have someone investigate this and tell me what they find.”

Start one read-only investigation. One agent can gather evidence and answer a focused question in a single conversation. Pick a compatible installed target, give it the scope and ask for evidence the caller can check. Ask only for a missing scope decision or authorization if the investigation needs an action outside the agreed access.

Use the [first dispatch example](../taube-docs/references/getting-started.md#3-send-the-first-dispatch), [service permission requests as they arrive](#service-caller-permissions-from-launch), then check the terminal result and spot-check the evidence. Follow up in the same conversation when the question relies on its findings. Use a fresh conversation with a fresh brief when you need an independent second look.

Return the findings, supporting evidence and gaps. If a separate authorized route recovered the answer, identify that route, the original failure and what remains unchecked.

## Choose a dispatch

| What you need | How to run it |
| --- | --- |
| Start one agent | `taube dispatch TARGET` reads the brief from stdin. Use `--prompt TEXT` for a short instruction or `--prompt-file FILE` for a file. |
| Select capabilities | Use `taube surfaces TARGET --models`, then choose advertised `--model ID`, `--effort LEVEL` and optionally `--session-mode ID`. Use `--installed-only` when downloads, repairs and background updates must be skipped. |
| Isolate edits | Set the working directory with `--cwd DIR`. Add [`--worktree [NAME]`](../taube-docs/references/parallel-jobs.md#isolate-a-job-in-a-local-worktree) for isolation and `--worktree-base REF` to start from a specific revision. |
| Prepare a new worktree | Use `--setup PROFILE` only with explicit approval for that account's setup commands. |
| Send local Git history | Use `--repo-local DIR --host NAME --request-id NAME --permission-mode deny` only when the named receiver is authorized to receive the commit and its history. |
| Run on another machine | [**Experimental**](../taube-docs/references/remote-hosts.md#remote-hosts). Use `--host NAME` for a configured SSH host, or `--host auto` with a positional target. Repeat `--host-label LABEL` for required labels and give `--host-wait-ms MS` once to wait for capacity. Use `--cwd DIR` for an existing receiver checkout. Use `--repo URL --ref REF` only with approval to publish a run branch even if there are no new commits. Remote runs require `--permission-mode deny`. Only pass `--allow-project-launcher` with explicit approval to run the checkout’s adapter command. Use an isolated account for untrusted repositories. |
| Set permissions | `--permission-mode caller` sends unmatched requests to the caller. Start the permission wait below on registration. `--allow KIND[:PATTERN]` grants scoped actions up front and `--no-allow` clears allowances. Use `--accept-edits` or `--no-accept-edits` to request the adapter's edit mode on or off. |
| Run in the background | `--detach` returns a registration receipt. Give the run a unique `--request-id NAME` within its `--dispatcher ID`. Use `--queue-timeout-ms MS` to bound the wait for a dispatch slot. |
| Send one brief to several agents | Repeat `--target SPEC` with `--detach` and optionally name the `--group NAME`. Use `--host NAME` to run a group remotely. Give writing agents separate worktrees, or explicitly share a working directory with `--shared-cwd`. |
| Continue a conversation | Use `dispatch --session ID` or `dispatch --alias NAME`. Give a target when creating a new alias. An alias conflicts with a request ID. For an active turn, `sessions send` queues a message and `sessions send --interrupt` redirects it. |
| Choose or recover output | `--output text` streams the reply, and `--output json` returns the structured outcome. Use `--result-file PATH` for one answer or `--result-dir DIR` for a group. For existing jobs, use the collection procedure below. |
| Recover caller scope | If caller detection fails, pass `--caller-harness NAME --caller-session-id ID` together. Reuse the recorded dispatcher for permission decisions and collection. |

- Add [external MCP servers](../taube-docs/references/configuration.md#connect-external-mcp-servers) only with explicit approval. For a new local conversation outside workflows, repeat `--mcp-server JSON` to replace the top-level `mcpServers` defaults. HTTP and SSE require advertised support. Use an absolute command for stdio. Follow-ups inherit access. Keep secrets out of arguments and protect plaintext session files.
- Supply each single-value option once. For example, choose one `--model` per dispatch or set `model=` per group member. See [repeatable options](../taube-docs/references/troubleshooting.md#an-option-appears-twice).
- Use `--require-caller-tool NAME` when the brief needs a caller tool. Use `--question-deadline DURATION` to apply the recommendation if the caller has yet to answer.

## 1. Discover the dispatch surface

Before the first delegation, honor any dispatch tool selected by the user or required by the host. When this skill is the entry point and the tool choice is open, check Taube availability and use it for the selected playbook. Ask about the tool only when the choice affects the outcome and remains unresolved.

Use the same Taube home for discovery, dispatch, and follow-up commands. For a custom store, run `taube --print-home` with the selected CLI invocation and set `LOSOFT_TAUBE_HOME` to the reported absolute path for subsequent calls. The default is `~/.taube`.

Run `command -v taube` in the host shell to check PATH. If found, check `taube --version` and `taube --help` for the commands and flags the task needs. For dispatch and native follow-ups, check for `--caller-harness`, `--caller-session-id`, and `--print-home`. An old development link can have a different feature set from its version label. If compatible, run `taube surfaces --host local` for local-only discovery. If missing or incompatible, check `npx --yes @losoft/taube@latest --help` and use that invocation if it supports the required features. Taube requires Node.js 22.13 or later and npm. With a standalone `npx skills add` install, the `npx` command runs the CLI without a separate global install.

Run discovery before offering Taube as a dispatch surface. Plain `taube surfaces` keeps local targets separate from `hosts[]` and probes only approved open connections or destinations where policy permits fresh connections. To probe a specific receiver use `taube surfaces --host NAME`. Use `taube surfaces --all-hosts` only for an authorized sweep. Add `--full` for registry data. Probe models separately, for example `taube surfaces TARGET --models --host NAME --cwd DIR` with a receiver directory.

Before a model probe, auth check or dispatch, inspect the [local launcher override](../taube-docs/references/discovery-notes.md#configure-a-local-launcher) in the working directory. In ordinary local use, a configured user `argv` wins. Otherwise `.acpxrc.json` selects the first matching `agents` key from the typed ID, ordered `x-taube.profiles` and registry ID. For example, `{"agents":{"grok-build":{"argv":["/path/to/grok","agent","stdio"]}}}` runs that executable directly with literal arguments. Trust the command before running it. Look for `worktree-override` as the launcher source.

Report each local target’s ID, name, availability and launcher from the selected listing. Use `--full` if you need `targets[].registry`. If `detectedFrom.command` is present, report it as the prerequisite. Include `detectedFrom.installHint` when present. For effort settings, run `taube surfaces --models --cwd DIR` and report each target’s `effortOption` and `effortIds` when available. Limit a discovery request to reporting these capabilities.

Read `launcher.source` for the effective launch method and `authenticated` with `checkedAt` for the last authentication observation. A null timestamp means authentication has never been checked. A null `authenticated` value means login remains unverified. To refresh any resolvable target’s status on request, run `taube auth check <target>` from the dispatch working directory. The check uses ACP without sending a prompt. When the user or orchestrator needs model choices, run `taube surfaces TARGET --models --cwd DIR` for one target or omit TARGET to query all adapters with the selected CLI invocation and the dispatch working directory. Offer the IDs in the target’s `modelIds` list. If the list is null, report its `modelError`. Use advertised `effortIds` when available. Otherwise obtain effort values from verified target information or the user. If discovery fails, report the failure.

For a requested local installation, use `taube install codex npx` or `taube install opencode binary` for the appropriate distribution. Check `taube surfaces` afterward. Use `taube registry add TARGET --argv /absolute/path/to/adapter` for a trusted custom launcher. Omit `--argv` to pin a catalog entry. Remove an overlay with `taube registry remove TARGET`. Check [updates](../taube-docs/references/discovery-notes.md#update-an-installed-adapter) with `taube install --update TARGET` or omit the target for all installations. Pins skip updates. Refresh the pin with `registry add` and reinstall to advance it.

Done when the orchestrator has the available choices or the reason discovery could not return them.

## 2. Dispatch the task

Choose [modes by job](../taube-docs/references/permissions.md#choose-a-session-mode-and-a-permission-mode) from `taube surfaces TARGET --models`.

For local writers in separate worktrees, use Claude `--session-mode auto` or Codex `--session-mode agent` with `--permission-mode caller` and an authorized waiter. For read-only review or research, use Claude `plan` or Codex `read-only` with `--permission-mode deny --no-allow`. For human decisions, use an advertised `default` with `caller` and clear allowances. Grok Build has no session modes. Avoid `bypassPermissions` and `agent-full-access`.

Before a Claude `auto` dispatch, name each authorized outward action and its exact target in the brief. For repeated commands, use a narrow `--allow` for matching ACP requests. Claude denies classifier blocks without forwarding them to the caller. Tell the agent to stop and report a denial without a workaround. Codex `agent` can still ask to leave the workspace sandbox. Answer within 60 seconds.

After launch, compare `sessionMode.applied` with `sessionMode.requested` on each session record. If the requested mode differs or remains unconfirmed, report it and stop before relying on that mode or continuing dependent work.

### Service caller permissions from launch

For a job started with `--permission-mode caller`, a foreground dispatch prints `taube sessions permissions ID` on stderr when a request is pending. Treat the printed command as shorthand. Reuse the original Taube home, caller identity, and dispatcher for permission commands. Repeat any explicit caller or dispatcher flags from dispatch. For a detached caller-mode job, use the session ID from the receipt and keep a permission waiter active until the run finishes.

```sh
taube sessions permissions ID --wait --include-action --report-finished
```

Let the harness wake on command completion. A background process whose output is read only on a timer still delays decisions. The command returns as soon as a request is pending. Inspect each returned action against the brief and caller policy. Answer it immediately with `taube sessions permission ID REQUEST_ID --option OPTION_ID` or `--cancel`. Immediately start the next wait after answering or receiving an empty list. An empty list means the 15-second wait expired. `{"finished":true}` ends monitoring for that run. On a command error, check the session state and caller scope.

For several jobs, keep one outstanding permission wait per active ID. Resume on the first completed wait and handle every returned request while the other waits remain active. A result-only wait, a periodic status check, or a sleep between requests can leave a worker blocked until its request expires.

For a named group, one `taube sessions permissions --group NAME --wait --include-action` covers its running caller-mode members. Respond using each entry’s `sessionId` and `requestId`. Keep a group result wait active alongside it. An empty permission list can mean an idle group or a finished one. Re-arm while members are active and stop once the result wait confirms completion.

### Answer callee questions

Check `questionPending` in `taube sessions wait ID --until-question` or `sessions watch`. Read `taube sessions questions ID`, then use `taube sessions answer ID --question-id QID --choose B[,C]`, `--text TEXT`, or `--other TEXT` when the question allows it. Add context with `--comment TEXT`. On supported routes, retrieve files with `taube sessions attachment ID ATT -o DIR` and send them with `--attach FILE`. Use the session’s original dispatcher and host. Continue waiting for the result after answering. In `sessions turns`, a late answer appears as a follow-up marked with `answersQuestionId`.

Keep the question wait and permission wait active at the same time when both routes are available. Answer questions and permissions independently, then re-arm the corresponding wait. A pending question holds its execution slot. A confirmed redirect closes an open question from the cancelled turn. A settled answer retains its receipt even if its queued turn is discarded. If an answer command loses its receipt, inspect question history before retrying the identical answer and attachments. A later follow-up answer continues the current attempt, and a workflow needs the completed reply from that continuation before it can report success.

The agent uses `ask_caller` for a decision that changes the outcome, `progress` to update the visible phase, and `brief` to recover the instruction and question history after compaction. Check the dispatch session’s `callerTools` for availability. Native Codex questions require a [qualified fresh local dispatch](../taube-docs/references/permissions.md#answer-a-caller-question) and support no attachments. Without an explicit deadline, a question expires after five minutes.

### Launch and follow up

Check the Git checkout and resolve the selected base commit before dispatch. Local `worktree.dirtyAtStart` flags source edits left behind when the base equals HEAD. A different base can report false even with local edits. See [worktree diagnostics](../taube-docs/references/troubleshooting.md#dispatch-cannot-create-a-worktree).

For a new worktree, use `--setup PROFILE` only with explicit approval for that executing account's profile. Check host-info.setupProfiles on named hosts. Avoid automatic placement. Setup runs before the adapter with the account's rights even under deny. Prefer installs with `--ignore-scripts` and isolate untrusted projects. Inspect session.setup on failure.

[**Experimental**](../taube-docs/references/remote-hosts.md#remote-hosts). Choose remote execution only when the user explicitly requests it. Report failures as failures of the experimental remote-host feature. Use the receipt’s `host` for subsequent operations and keep follow-ups on that host.

For remote discovery, read `hosts[]` in `taube surfaces` and report usable hosts and targets. For `probeStatus: "skipped"`, give the host name and its `fix` to the user. For example, ask them to run `taube hosts connect berry` in a terminal. Never start a connection that would prompt for a passphrase, password or host key. Obtain consent before `taube hosts check NAME --install` or any remote adapter install.

Only on explicit request, choose `--host NAME` or `--host auto`. Omit `--host` for local work. Remote dispatch requires `--permission-mode deny`, including automatic placement and `dispatch --session` follow-ups. A detached SSH dispatch rejects result paths. Save answers with `taube sessions wait ID --host NAME --result-file PATH` or use `--result-dir DIR` for a group.

**Check the connection.** Start with `taube hosts --passive --json` for local connection information without remote commands. Use `taube hosts --connected --json` for approved open connections. Branch on a host's `errorCode`, not on the legacy `error` string. For `auth_required` or `host_key_unknown` have the user run `taube hosts connect NAME` in a terminal and verify any new fingerprint. Never suggest `taube hosts connect` for `host_key_changed` or `host_key_verification_failed`. Stop and ask the user to verify the fingerprint independently.

- Check the launcher with `taube hosts check NAME --no-install --skip-auth --json`. Omit `--skip-auth` when adapter login probes are intended. Check the launcher result separately from SSH success.
- Get separate consent for [public key installation](../taube-docs/references/remote-hosts.md#ssh-key-login) and [agent retention](../taube-docs/references/remote-hosts.md#ssh-agent-status). Have the user confirm the destination and SHA256 fingerprint in `taube hosts connect NAME --copy-key`. An explicit path without a terminal authorizes copying. Check `keySetup` for a verified fresh login. On a new connection, `taube hosts connect NAME --add-key` requests retention in the local SSH agent subject to SSH policy and lifetime. Inspect `keyAgent.status` separately. Neither grants placement consent.
- When `generationBoundSessions` is supported, read `masterGeneration` from the approved connected row. Use `taube hosts check NAME --connected-only --master-generation GENERATION --no-install --skip-auth` or the same pair on existing session commands. [Managed connections](../taube-docs/references/remote-hosts.md#bind-a-command-to-an-open-connection) require explicit SSH destinations and reject fresh dispatch. On `connection_lost` verify the replacement generation and inspect uncertain work. On `ssh_channel_refused` free a channel or combine waits on that host. Other sessions may still be running.

**Choose placement.** Use one positional target for `--host auto`. Local is eligible without labels. Repeat `--host-label LABEL` to require all labels. Keep groups on one named host or dispatch separate jobs for distribution. Automatic remote candidates need an approved open connection or separate permission for future connections via `taube config set hostPolicies.NAME.autoConnect true`. Revoke with `taube config unset hostPolicies.NAME.autoConnect`. A saved key alone is insufficient.

For `No eligible host.`, inspect `errorCode: "no_eligible_host"` and each host’s `name`, `reason` and `fix` in dispatch `--output json`. Check labels, connection approval, compatible inspection, launcher and login before retrying. For `connection_required` have the user connect the approved host. For `adapter_auth_unknown` or `adapter_unauthenticated` refresh with `taube auth check TARGET --host NAME` on a named receiver or `taube auth check TARGET` locally. Automatic placement requires `authenticated: true`, `checkStatus: "ok"` and `authState` of `authenticated` or `not_required`. For `no_free_slot` check global and target slots and use `--host-wait-ms MS` to wait for capacity.

**Choose a checkout.** Confirm which hosts may receive the brief and code. Use one of these [checkout options](../taube-docs/references/remote-hosts.md#choose-a-checkout).

- For an existing receiver checkout use `--cwd DIR`, optionally with `--worktree` for isolation. Verify the revision there.
- For an approved transfer without publication, use `taube dispatch TARGET --host NAME --repo-local DIR --ref HEAD --permission-mode deny --detach --request-id patch --prompt-file task.md`. This sends committed history to one named receiver without an origin. Local edits, submodule repositories and LFS objects stay behind. Wait, inspect `worktree.delivery` and run `taube sessions fetch ID --host NAME --into DIR --json`. Review the pinned `localRef` before merging.
- Only with approval to publish a branch, check access with `taube repositories check URL --ref REF --host NAME` and dispatch with `--repo URL --ref REF`. Completion pushes even without new commits. Hooks can still reject the push. Check the session outcome and delivery separately. Before `taube sessions push ID --host NAME` inspect the pinned commit, correct access and confirm publication, especially for a partial result. A retry leaves the agent outcome unchanged.

Both transfers replace `--cwd` and `--worktree`. Keep the host launcher unless the user approves the checkout’s executable. Reuse the same request ID and inputs on a lost receipt.

Use a registry ID or alias as the dispatch target. Browse `taube surfaces --registry` for catalog IDs. Use the target, working directory, and settings authorized by the user or the enclosing orchestration workflow. Write a self-contained brief with the task, relevant files, scope, and expected result.

Try dispatch, resume, and continue without caller flags first. On `caller_required` or `caller_ambiguous`, retry with `--caller-harness NAME --caller-session-id ID`. On a dispatch retry, reuse the same brief and request ID. Use the calling harness label and its actual conversation ID. For CI without conversations, use a stable job ID. If you have no caller ID, report the error. On `caller_conflict`, retry without both flags. Read `errorCode` with `--output json` or read the code in the stderr diagnostic.

An explicit `--dispatcher ID` takes precedence over `TAUBE_DISPATCHER` and Codex or Claude Code dispatcher defaults. If none applies, Taube uses the manual pair as `NAME:ID`. If the pair supplies the dispatcher, reuse it on resume and continue. For session lookup, pass the recorded dispatcher with `--dispatcher ID`. For a GitHub Actions job running Codex without a dispatcher, use this fallback after a caller detection error.

```sh
caller_id="$GITHUB_REPOSITORY/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT/$GITHUB_JOB"
taube dispatch codex --session-mode read-only --permission-mode deny --no-allow --detach --request-id review --prompt-file review.md \
  --caller-harness codex --caller-session-id "$caller_id"
taube sessions wait --dispatcher "codex:$caller_id" --request-id review --include-result
```

Pass the brief on stdin to `taube dispatch <target> [--model ID] [--effort LEVEL] [--cwd DIR]` when using the compatible CLI on PATH. Otherwise, pass it on stdin to `npx --yes @losoft/taube@latest dispatch <target> [--model ID] [--effort LEVEL] [--cwd DIR]`. Use the CLI invocation selected during discovery throughout the task to avoid sending the brief twice.

For a short brief, use `--prompt TEXT`. For an existing UTF-8 text file, use `--prompt-file FILE`. When the caller needs a structured result, use `--output json` and read `status`, `exitCode`, `text`, and `error`. The output also includes the Taube `sessionId` and the adapter’s `acpSessionId`.

Configured defaults can set model, effort, mode, permission mode, allowances and output. Before dispatch, run `taube config list --effective --target ID --output json` to see each value and its source. CLI flags override target settings and global defaults. On a new dispatch, allowances merge across all three. A follow-up inherits the source run's allowances. `--allow` replaces them only on a follow-up that starts a new run; a running session rejects a changed `--allow`.

When a model or effort is selected, pass it explicitly. Omit an optional setting only when the target default is acceptable to the caller. If Taube rejects an unsupported effort, report the advertised values from the error when present. If the target cannot select a required setting, report the limit and ask for a supported choice.

For a shared brief, register a group in one call. Repeat the quoted target specification for each member. Supply its discovered model and effort IDs.

```sh
taube dispatch --detach --group compare --prompt-file brief.md --worktree \
  --target 'codex,model=MODEL,effort=high' --target 'claude,model=MODEL,effort=high'
taube sessions wait --group compare --include-result
```

Read the group summary even when wait exits 0. Check each member's selection and `reportedModelSource`. Use `--result-dir DIR` for separate answer files. Use `--worktree` for isolated edits or `--shared-cwd` when shared writes are intended. The caller selects the winner. Preview disposal of a losing member with `sessions prune --remove-worktree ID --discard-commits`. Apply the authorized removal with `sessions prune --remove-worktree ID --discard-commits --apply`.

To start new conversations in parallel, use `dispatch --detach` and give each dispatch a unique `--request-id NAME` under the same dispatcher. The receipt confirms registration only. Taube sends no separate completion notification for a detached dispatch.

For a [lost receipt](../taube-docs/references/parallel-jobs.md#recover-a-lost-receipt), repeat the identical named single-target detached dispatch in the same home, caller and dispatcher scope, including the original follow-up source if any. While the record exists, collect the original run with `taube sessions wait --request-id NAME --exact --include-result`. Changed work needs a fresh ID. On `request_start_uncertain`, inspect the original record before risking duplicate work.

Automatic placement saves the route before forwarding. For an abandoned request, use `taube sessions release-route --dispatcher DISPATCHER --request-id NAME` from the original caller home and identity, without `--host`. The original receiver must prove pruning or block the old attempt from starting. If the registration remains or receiver identity cannot be verified, keep the route and [recover on that receiver](../taube-docs/references/remote-hosts.md#recover-a-lost-receipt). Retry a lost release response before choosing another host.

**For caller-mode jobs, start the permission waiter above as soon as each receipt arrives.** For other detached work that is part of the current task, run `sessions wait --include-result` immediately after registration, or after the last registration in the batch. On every wait, use the original `--dispatcher ID` and the exact Taube session IDs or `--request-id` values. If the receipt has no dispatcher, use `--all` with the exact Taube session IDs.

After registering `review-api` and `review-tests`, use the recorded dispatcher in `$dispatcher` to wait for both jobs.

```sh
taube sessions wait --dispatcher "$dispatcher" --include-result \
  --request-id review-api --request-id review-tests
```

Add `--any` to handle results as they arrive. Repeat `--request-id` or `--alias` to select several jobs, or wait on one group.

```sh
taube sessions wait --any --request-id review-api --request-id review-tests --alias review
taube sessions wait --any --group compare
```

A running or queued request appears in `pendingSessionIds`. Only names awaiting registration appear in `pendingRequestIds`. Successful `--any` JSON includes `pendingRequests` with one `{ sessionId, requestId, label }` per pending session ID, in the same order, even when empty. The first explicit request selector that resolves to each session supplies its request ID, including after follow-ups and deduplication. The group label comes from the selected session or its source. Group waits use the claim's label and `<group>.<label>` request ID, including for members awaiting registration. Missing labels and request IDs are null. Older receivers can omit the field. Process every returned terminal record, then wait again using the pending selectors.

If the shell tool yields a command session for a still-running waiter, resume that same command session on this turn until the wait returns. A shell time slice gives you a handle to the running command. Completion arrives through the waiter's output.

If `sessions wait` may outlast the harness's foreground limit, run one blocking `sessions wait` command per harness background job with a long harness timeout. Use the wait command as the job itself and leave out shell `&`. Collect output from that same job and keep only one active waiter per request.

Tell the dispatched agent in its brief to finish the work and collect background results before ending its turn. Taube provides no automatic wake-up when an internal job finishes. On Linux, Taube terminates background processes that retain the run marker when the dispatch finishes or stops.

Use `sessions send --request-id NAME` for a targeted follow-up and `sessions turns --request-id NAME` for earlier turns. Match a follow-up receipt's `messageId` to its turn, or check `messages` for queued messages or discarded messages. Later turns respect model and effort changes made in the conversation. Report the latest adapter selection from `selection.confirmed` in `sessions list` or `sessions wait`. When present, `reportedModel` identifies the concrete model reported for the turn.

Done when the foreground dispatch returns, the detached wait returns the requested results, or Taube reports an error that prevents collection. Registration alone suffices only for an explicitly start-only request.

When a dispatch fails, inspect `failure.code` and the attempt’s `promptDelivered` before retrying. For a queued follow-up, check its own message ID in `sessions turns`. A receipt confirms queuing. Only `promptDelivered: false` confirms that the adapter did not receive that prompt.

## Check your sessions

Run `taube sessions` or `npx --yes @losoft/taube@latest sessions` to see the current dispatcher’s jobs. Use `--dispatcher ID` if the dispatch used a different dispatcher. Add `--status running` for active work or `--status finished` for all terminal outcomes. Read each record’s `status` and `exitCode` before reporting success. Use `--all` when the user asks for an overview across dispatchers. For a read-only request about existing results, collect from the original dispatcher and leave its jobs running.

For remote jobs, identify the receiver by the receipt’s `host` and the sender by the optional `origin.hostname`. Continuous watch reports changes to `setup.status` and `worktree.delivery`. Watch each receiver separately with `taube sessions watch --host NAME --dispatcher DISPATCHER --id SESSION_ID`. Check delivery even on a completed session. Older records can omit these fields.

For an empty scoped list, read [`outOfScope` counts](../taube-docs/references/concepts.md#read-sessions-by-caller). To [inspect a running job](../taube-docs/references/parallel-jobs.md#inspect-a-running-job), check `lastActivityAt`, `timing` and `contextWindow`. Treat missing data as unknown. Report the latest cumulative `contextWindow.cost` with its unit once. Activity alone never wakes `taube sessions watch --id ID --once`.

For a new instruction in an existing conversation, use `taube dispatch --session ID --prompt TEXT` or `taube dispatch --alias NAME --prompt TEXT` when the installed CLI supports it. A new alias also needs a target. Alias lookup uses the caller conversation and invocation project. Check delivery with `taube sessions turns --alias NAME`.

For a finished conversation, use `taube dispatch --session ID --detach --request-id NAME --prompt TEXT`. Save the new run's `sessionId` from the receipt for the next round. For parallel follow-ups, dispatch once per conversation with a fresh request ID, then collect them together.

```sh
taube sessions wait --dispatcher "$dispatcher" --request-id api-fix --request-id tests-fix --include-result
```

Wait follows the newest run from any run or request ID, including a failed follow-up superseded by a retry. Read the returned run's `id`, `turnNumber` and optional `followedFrom`. Use `--exact` to wait for the initially selected run.

Use `--session-mode ID` to request an advertised session mode independently of `--permission-mode`, Taube’s own permission policy. The deprecated alias `--mode ID` still works, warns on stderr and stops working in a later release.

Reserve `--session-mode`, `--model`, `--effort`, and `--cwd` for new conversations. A session follow-up keeps the recorded target. For an alias, omit `--request-id`. For a running adapter, omit `--request-id` as well. It queues the message in the current run even with `--detach`. Check its delivery with `taube sessions turns ID` before retrying.

To stop a running dispatch, use `taube sessions stop ID` or `taube sessions stop --request-id NAME` in the same dispatcher scope. An accepted stop prints `status: "stopping"`. The interrupted foreground dispatch exits 130.

To redirect a running agent instead, use `taube sessions send ID --interrupt --prompt TEXT`. Taube cancels the running turn and starts the message as the next turn of the same run, so the agent keeps its context. Expect exactly one JSON line. `status: "delivered"` names the new `turn` and the `interrupted` turn. `status: "queued"` means no turn was cancelled and the message runs as an ordinary follow-up. `status: "forced_stop"` (exit 2) means the turn ignored the cancel for the grace period (`--interrupt-timeout-ms`, default 10000) and the run ended; use the printed `next` command to continue. An error line (exit 1) carries `code`, for example `not_owner`, `interrupt_pending` or `unsupported`. Taube takes the interrupting dispatcher from `TAUBE_DISPATCHER`, otherwise from the caller's default dispatcher, never from `--dispatcher`. It must equal the job's recorded `dispatcher`. If the job was started with `--dispatcher ID`, run the interrupt with `TAUBE_DISPATCHER=ID` to avoid `not_owner`. Add `--discard-queued` to drop messages queued before the interrupt. Use `--force` only when the user authorized interrupting another dispatcher's session. Pending permission requests of the cancelled turn become stale. The cancelled turn can leave partial edits; the new message starts with a note that asks the agent to check the current state (`defaults.interruptNote`). A foreground dispatch stays attached and reports `interrupted` in its result. Use `taube sessions wait ID --exact-turn N` to wait for one turn, also when an interrupt ended it.

If an interrupt returns `outcome_unknown` at the deadline, the replacement can still run. If it confirms later, Taube records the redirect and applies `--discard-queued` to the original backlog.

Use `--allow KIND` or `--allow execute:GLOB` to grant authorized requests up front. A bare kind such as `--allow edit` grants the whole kind without a path check. Prefer an exact command such as `--allow 'execute:node --test test/api.test.js'`. A pattern like `node --test*` also matches `node --test --require=extra.js`. Follow-ups inherit allowances. Supplying allowances for a resumed run replaces its list. Use `--no-allow` to clear inherited or configured allowances.

By default, Taube cancels unmatched ACP permission requests unless the config sets `permissionMode` to `caller`. If the calling harness is allowed to answer them, start the dispatch with `--permission-mode caller`. List pending requests with `taube sessions permissions ID` and answer one with `taube sessions permission ID REQUEST_ID --option OPTION_ID` or `--cancel`. In a Claude Code terminal with the native Taube plugin, `/taube-permissions SESSION_ID` reviews a request. See [Answer a live permission request](https://github.com/lorenzh/taube/blob/main/plugins/taube/skills/taube-docs/references/cli.md#answer-a-live-permission-request).

For a failed or interrupted run with an ACP ID, use `taube sessions continue ID --output json` in the same dispatcher scope. You can also select the source with `--request-id NAME`. At a terminal or with blank stdin, the agent checks partial work before continuing the original task. Supply a different instruction with `--prompt TEXT`, `--prompt-file FILE`, or piped text. Save the new Taube ID from the result. If the adapter cannot load the session, report the error.

Keep [Codex load notices](../taube-docs/references/resume.md#how-both-commands-load-the-session) in stderr and `warnings` separate from the answer. Verify `selection.confirmed` after restoration.

When a running session needs context space, use `taube sessions compact ID`. Check the queued message and the next reported `contextWindow` for its outcome. To clean up old history, preview `taube sessions prune --older-than 30d` in the requested dispatcher scope. Add the receipt’s `--host NAME` to apply that scope on a remote host. Add `--apply` when the user has authorized removal. For a [workflow-only storage limit](../taube-docs/references/parallel-jobs.md#prune-sessions-and-workflows), preview `taube sessions prune --mine --max-bytes 1073741824`. Age-based pruning reports `"commits"` for local changes or an advanced branch. A dirty detached checkout reports `"commits"` because Taube checks dirty files first. A clean detached checkout reports `"detached"`. Preview can save interrupted records when it detects lost owners.

Preview explicit removal with `taube sessions prune --remove-worktree ID` in the same scope and on the same host as collection. Adding `--apply` discards tracked and untracked changes and keeps the session record. Without `--discard-commits`, the run branch stays and appears in `keptBranches` as `"at-base"` or `"moved"`. Adding `--discard-commits` permits deleting the branch and discarding otherwise unsaved detached commits. A branch in use by another checkout stays with reason `"checked-out"`. The host’s bare repository and branches on `origin` stay intact. For a whole cache, run `taube repositories list --host NAME --json` and preview `taube repositories prune --id CACHE_ID --host NAME`. Apply only an authorized removal. Respect active claims and retained results. See [worktree removal](../taube-docs/references/cli.md#remove-a-dispatch-worktree).

Use `taube sessions wait ID --include-result` to collect the result. For [incremental replies](../taube-docs/references/follow-ups.md#follow-live-turns), use `taube sessions turns ID --watch --deltas`. Replace state on each snapshot and restart from a fresh snapshot on a `seq` gap. For live metadata, run the continuous `taube sessions watch --id ID` in the same dispatcher scope. It streams updates including `acpSessionId` and `permissionPending` and exits when that run finishes.

For an authorized editing task in Claude, `--accept-edits` requests Claude’s native edit mode. Bash still requires permission. For a registered or managed Codex adapter, on selects `workspace-write`, including sandboxed shell commands. Taube can deny only ACP permission requests. Switch off with `--no-accept-edits` for Claude `default` or Codex `read-only`. Codex still permits sandboxed read commands. On terminal follow-ups either switch applies before the prompt. Running sessions reject both switches and `--no-allow`. PATH and custom launchers lack a trusted off mapping. If the job fails, inspect `failure.code`, `failure.toolKind`, `failure.toolName`, and `failure.toolTitle` where present.

For a job requiring delegated permission decisions, use `--permission-mode caller` only when the calling host permits it. In a Claude Code terminal with the native Taube plugin, review a live request with `/taube-permissions SESSION_ID [DISPATCHER]`. Follow-ups inherit the source run’s permission mode. Use `--permission-mode caller` or `--permission-mode deny` to change it when starting a new run. Review any new requests using that run’s Taube ID.

In Claude Code, the permission commands run through the Bash tool. Without an allow rule, Claude Code asks for approval on every 15-second poll. If the prompts repeat, tell the user to add both rules to the calling session’s Claude Code settings, for example `.claude/settings.json` in the project. Change settings only when the user asks.

```json
{
  "permissions": {
    "allow": [
      "Bash(taube sessions permissions *)",
      "Bash(taube sessions permission *)"
    ]
  }
}
```

The first rule covers the poll and the second covers the answer. They allow the Taube commands only, not the delegated command.

Add `--include-action` for the structured shell or edit payload. The native Claude Code `/taube-permissions ID` pane can grant a complete Codex shell command under the caller’s policy and shows other requests, including Claude Bash requests without a reported directory, for refusal or cancellation.

In caller permission mode, `permission_rejected` means the caller selected a reject option and the adapter ended that turn with `cancelled`. If the adapter continues after the rejection, use the eventual run outcome.

## Collect existing jobs

During collection, use the remote execution rules above. If discovery shows a skipped host, give the user its `fix` and keep its results pending. Keep the original Taube home and caller scope. List the current dispatcher’s jobs with `taube sessions --mine`, or specify the recorded `--dispatcher ID`. Across dispatchers in one conversation, use `--caller-harness NAME --caller-session-id ID` with list, wait and turns. A receipt with a null dispatcher needs `--all` and the exact session IDs. For remote jobs, collect separately per host and pass its `--host NAME` to each command. For authorized cleanup after collection, use the same host and dispatcher options with [`sessions prune`](../taube-docs/references/cli.md#prune-sessions-and-workflows).

Select the requested jobs by session ID or by matching their `requestId` in the list. For “collect the next one”, use the IDs still pending from the previous collection. Return an empty selection immediately. For caller-mode jobs you own, keep the permission waits above active while collecting.

Pass all selected IDs, including finished jobs. This returns every finished run in the current snapshot or waits for the first completion:

```sh
taube sessions wait --mine --exact --any --include-result "$first_id" "$second_id"
```

Use the selected scope in place of `--mine`. Keep `pendingSessionIds` and `pendingRequestIds` for the next collection. To save answers locally, use `--result-file PATH` for one run or `--result-dir DIR` for a batch, including when collecting from a remote host.

## 3. Report the result

For each collected run, report its ID, request name, target, status and exit code. Label a transcript-derived response with its source. For interrupted or failed runs, report available failure details and interruption history. For a foreground dispatch, read the result when the command exits. For detached work, check each terminal record’s status and exit code, then read `result.text` when available. If you need details, open `sessions turns` in the same scope. Report the result and the agent’s verification. For a failed or interrupted run, report the record’s `error` when present, or use the available stop reason.

If the result output is lost or truncated, recover the matching turn's `response` with `taube sessions turns ID` in the original dispatcher scope. Reuse the recorded response to avoid sending the prompt twice.

Done when the caller has each requested job’s terminal outcome and available result, or the concrete error preventing collection. For an explicitly start-only request, report the registration receipts.

## Example

For a Claude Code review using target defaults, confirm `claude` in `taube surfaces`, then pass the brief to Taube.

```sh
taube dispatch claude --cwd "$PWD" <<'BRIEF'
Review the README for broken relative links. Return each link and its line number. Leave the files untouched.
BRIEF
```

If using the npm fallback, confirm `claude` in `npx --yes @losoft/taube@latest surfaces` and dispatch with the same brief on stdin.

```sh
npx --yes @losoft/taube@latest dispatch claude --cwd "$PWD" <<'BRIEF'
Review the README for broken relative links. Return each link and its line number. Leave the files untouched.
BRIEF
```
