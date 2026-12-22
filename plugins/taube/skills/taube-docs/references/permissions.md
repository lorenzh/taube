# Authentication and permissions

`taube surfaces` reads the last known `authenticated` value and its UTC timestamp, `checkedAt`. A new target starts with `authenticated: false` and `checkedAt: null`, meaning it still needs a check. To refresh one target explicitly, run:

```sh
npx @losoft/taube auth check codex
```

Replace `codex` with any target Taube can dispatch to, such as `claude`. The check launches any resolvable target as dispatch would from the current directory. It uses `auth/status` when advertised and waits up to 5 seconds for a status update if the reply is unknown. If the capability is absent or the status stays unknown, it tries opening an ACP session with no MCP servers. The check never sends a prompt.

The JSON result includes `target`, `authenticated`, `state`, `method`, and `checkedAt`. The check exits 0 for `authenticated` or `not_required`, and 1 for `unauthenticated`. If a session opens and login remains unverified, Taube reports `authenticated: null` and `state: "unknown"`, prints a note on stderr, and exits 0. `surfaces` shows the last observed value and timestamp.

The local ACP probe has a 30-second deadline after launcher resolution. On timeout or another check error, Taube reports the reason on stderr and exits 1. A failed check excludes the adapter from automatic placement. The previous observation remains visible under `previous`. Use `taube auth check TARGET --host NAME` to check an installed adapter remotely. The remote deadline includes launcher resolution.

A completed dispatch turn also records `authenticated: true` and refreshes the timestamp. If the adapter returns ACP error `-32000` (authentication required), Taube records `false`. To sign in, use the target CLI.

The resolved registry entry’s `x-taube.envFromPath` maps environment variable names to executable names. Before launching the adapter, Taube fills an unset variable if it finds the executable on `PATH`. The bundled Codex entry uses this hook to set `CODEX_PATH` from `codex`. The bundled Pi entry uses it to set `PI_ACP_PI_COMMAND` from `pi`.

By default, Taube cancels ACP permission requests and fails the dispatch. For a tool permission failure, foreground JSON and the saved record include `failure.code: "permission_required"` and the available tool action or kind. When the adapter supplies a valid tool name, the failure also includes `failure.toolName` (for example, `Bash`). Taube never derives this name from the command or title. A detached worker exposes the same fields through `sessions wait`. Use `--accept-edits` or `--no-accept-edits` to request and verify the adapter session mode before the prompt.

| Recorded registry or managed launcher | On | Off |
| --- | --- | --- |
| `claude-acp` | `acceptEdits` accepts edits and still prompts for Bash. | `default` restores normal permission checks. |
| `codex-acp` | `workspace-write` permits workspace writes and sandboxed shell commands without an ACP permission request. | `read-only` permits sandboxed read commands without approval. |

Taube’s `deny` policy can cancel only requests the adapter sends. For other launcher sources, including PATH and custom argv, on requires the literal advertised and confirmed `acceptEdits` mode. Off fails because no safe mapping is known. Such launchers cannot serve a workflow step that requires read-only mode. A missing mapping or advertised mode yields `mode_unavailable`. Missing or conflicting confirmation yields `mode_unconfirmed`. Both failures precede the prompt.

With `--detach`, the CLI can exit 0 with a registration receipt before the worker checks the session mode. Use `sessions wait` to see the run’s outcome. The target controls permissions for its built-in tools. The calling host's Auto mode does not apply to the target. The calling host still controls access to the provider and local session files. Taube supplies no ACP file or terminal operations.

## Session mode and permission mode

The two settings sound alike, but they control different things.

- `--permission-mode deny|caller` is Taube's own policy. It decides who answers an ACP permission request. For example, `--permission-mode caller` gives the calling agent up to 60 seconds to answer each request, while `deny` cancels it.
- `--session-mode ID` selects a mode that the adapter advertises and applies inside its own session. For example, `--session-mode plan` asks Claude for its plan mode. Taube records `sessionMode.requested` and `sessionMode.applied`.

A session mode is not a permission policy: an adapter mode that permits edits still leaves `deny` in force for the ACP permission requests the adapter sends. The configuration key is `sessionMode`; `taube config list --effective` reports it under that name.

`--mode ID` is the deprecated alias of `--session-mode ID`. It applies the same session mode and prints one warning on stderr. It stops working in a later release. Both flags together with different values fail.

## Choose a session mode and a permission mode

For a new local dispatch, read `modeIds` from `taube surfaces TARGET --models` in the job directory. Taube cannot add a mode the adapter does not advertise. Grok Build has no session modes. Choose another target when a specific mode is essential. Remote runs require `--permission-mode deny`.

| Job | Adapter session mode | Taube permission mode | Reason |
| --- | --- | --- | --- |
| Write code in a dedicated worktree | Claude `auto` or Codex `agent` | `caller` | Routine local work can proceed while an authorized caller handles exceptions. A worktree separates edits but cannot contain network or filesystem access. |
| Read-only review or research | Claude `plan` or Codex `read-only` | `deny` | Restrict the adapter and cancel unexpected requests. Clear configured allowances with `--no-allow`. |
| A person decides each request | `default` where advertised | `caller` | Clear allowances and keep the person available for every ACP request. Actions the adapter permits internally never reach Taube. |
| Avoid for delegated work | `bypassPermissions` or `agent-full-access` | Neither policy restores the adapter's checks | A tool can act without asking Taube. |

For example, after checking the advertised modes, use `taube dispatch codex --session-mode read-only --permission-mode deny --no-allow --prompt-file review.md` for a review. For a required read-only boundary, also restrict access at the filesystem or sandbox level.

**Verify each requested mode.** After dispatch, compare `sessionMode.applied` with `sessionMode.requested` in the session record. A detached receipt arrives too early for this check. Read the updated record through `taube sessions watch --id ID` or `taube sessions wait ID`. If the applied mode differs or remains unknown, report both values and stop before relying on that access or starting dependent work. An unavailable requested mode can leave the adapter default in effect.

### What the caller will see

| Writer | If the action exceeds the mode's limits |
| --- | --- |
| Claude `auto` | A classifier block denies that action without forwarding a request. The agent may continue. Ask it to stop and report any blocked step. |
| Codex `agent` | The agent can request approval for actions such as network access or writes outside the workspace. Keep a permission waiter active. An unanswered request expires after 60 seconds and can fail the job with `permission_required`. |

For Claude, put each authorized outward action and its exact destination in the brief, along with explicit boundaries. For a repeated command, an exact Taube allowance such as `--allow 'execute:bun test'` can approve a matching ACP request on this run and inherited follow-ups. It cannot override a classifier block. Avoid broad patterns. If an action is blocked, review it separately with the user.

Claude Auto requires a supported model and can fall back to manual approval. Classifier calls can consume billable tokens and do not guarantee safety. Claude can resume prompting after three consecutive blocks or twenty total. Whether those prompts reach Taube remains unverified. Keep the waiter active even when the first requests never arrive.

In [one seven-agent comparison](https://github.com/lorenzh/taube/issues/385), Claude `acceptEdits` with `caller` sent 366 requests in about 28 minutes, with about 52 minutes of combined waiting. With `auto` and `caller`, a comparable batch sent zero in about 40 minutes. The comparison counted requests, not tokens. In the follow-up sample, none of 30 Codex `agent` sessions working inside the workspace requested approval. That sample did not exercise actions outside the sandbox.

## Allow a tool or command up front

Prefer a narrow command such as `--allow 'execute:node --test test/api.test.js'`. The broader `node --test*` also matches `node --test --require=extra.js`. Quote the pattern so your shell passes the asterisk to Taube. Each `*` matches any characters and the pattern must cover the whole command. Commands containing a newline, semicolon, ampersand, pipe, angle bracket, dollar sign, backtick or parenthesis cannot match a command pattern. For an argument array, Taube requires nonempty words without whitespace or control characters and joins them with single spaces.

The request must report an absolute directory inside the session directory. Taube resolves symlinks in both directories before checking containment. If either path cannot be resolved, the command pattern does not match. Claude Bash can omit the directory and supply a timeout or description. In that case Taube assumes the session directory. It cannot verify the shell’s actual directory after an earlier `cd`. Background and sandbox-override inputs prevent a command match.

Taube remembers open tool identities across queued messages. A completed or failed tool frees its slot. If a new tool needs a slot while 1000 identities are open, only identities already tracked remain eligible for command patterns for the rest of the run. Bare kind allowances still apply.

Accepted kinds are `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode` and `other`. A bare kind such as `--allow edit` grants the entire ACP tool kind without a path check. During a prompt, Taube selects the first offered `allow_once` for a match and records the matching allowance in the permission event. All other requests follow the effective permission mode. The adapter’s `--accept-edits` setting grants no Taube allowance.

A new run inherits the source record’s `allowances` list. Supplying any `--allow` options replaces that list for the new run. Use `--no-allow` to clear all configured or inherited allowances. A queued message can repeat the running session’s list in the same order.

## Answer a caller question

Check `callerTools` in the session JSON. Each tool has its own availability. An agent can use `progress` to report its current phase, `brief` to reread the instruction and question history after compaction, and `ask_caller` to request a choice or text answer. Repeat `--require-caller-tool NAME` for tools the job needs. If any are unavailable, dispatch fails before prompting with `required_tool_unavailable`.

For example, on a qualified local Codex ACP 2.15.0 registry install, start a fresh session with default model, effort and session mode, no allowances and a live caller channel.

```sh
taube dispatch codex --installed-only --detach --permission-mode caller --no-allow \
  --require-caller-tool ask_caller --prompt 'Ask me which format to use before drafting the example.'
```

This profile supports text and choices only. Native loads can expose `progress` alone. Native `brief` is unavailable. Check capabilities again on each run. [External MCP registrations](configuration.md#connect-external-mcp-servers) are separate.

Use the receipt’s session ID and keep the original caller, dispatcher and Taube home. Run these waits **concurrently**. Handle [permission requests](#answer-a-live-permission-request) separately, even while deciding how to answer a question.

```sh
taube sessions wait "$ID" --until-question
taube sessions permissions "$ID" --wait
```

On `questionPending: true`, read the context, recommendation and consequences. Answer the open `question.id` using one form that matches its kind.

```sh
taube sessions questions "$ID"
taube sessions answer "$ID" --question-id "$QID" --choose B --comment "Matches the existing files"
taube sessions answer "$ID" --question-id "$QID" --text "Use JSON"
```

Use comma-separated IDs for multiple choices or `--other TEXT` if offered. On attachment-capable routes, fetch a file with `taube sessions attachment "$ID" "$ATT" -o downloads` or repeat `--attach FILE` on an answer. See [attachment limits and inline retrieval](cli.md#answer-a-callee-question).

Repeat the question wait until the run ends, then [collect the result](parallel-jobs.md#wait-and-collect-results) separately. An answer can arrive as a tool result or a follow-up marked `answersQuestionId`. If the receipt is lost, check question history before retrying the identical answer and files.

One question can be open at a time, up to three per session. It [holds an execution slot](configuration.md#limit-concurrent-sessions). By default it expires after five minutes. Set `--question-deadline 30s` on dispatch only if the live runner should apply the recommendation automatically after 30 seconds without an answer.

## Answer a live permission request

If its policy permits delegation of permission decisions, the calling harness can select `--permission-mode caller`. The harness applies that policy to each request and obtains any required user consent. Taube reads no host approval setting. If the summary gives too little detail for a decision, cancel the request.

Taube saves the effective mode as `permissionMode` in each run’s session record. Follow-ups with `dispatch --session`, `dispatch --alias`, `sessions resume`, and `sessions continue` inherit the source run’s mode. Older records without the field default to `deny`. To override the mode for the new run, pass `--permission-mode caller` or `--permission-mode deny`. A queued message for a running session uses its current mode, and a conflicting override is rejected.

```sh
taube dispatch codex --detach --permission-mode caller --prompt "Review the sample project."
taube sessions permissions "$session_id" --wait
```

A foreground dispatch prints `taube sessions permissions ID` to stderr once per pending request. Treat the printed command as shorthand. Reuse the original Taube home, caller host, conversation ID and dispatcher for each permission command. Repeat any explicit dispatcher or caller flags from dispatch. The local OS account controls access to the channel credentials. In JSON mode, stdout still carries a single result.

For a detached dispatch, use the Taube `sessionId` from the registration receipt. Watch for `permissionPending: true` with `taube sessions watch --id ID` or poll with `taube sessions permissions ID --wait`.

While a request awaits a decision, the `sessions list`, `sessions watch` and `sessions turns` views show `permissionPending: true`. When no requests remain, Taube omits the field.

Without `--wait`, the list returns immediately. With `--wait`, it returns a pending request list or an empty list after 15 seconds. Each entry contains an opaque `requestId`, the offered option IDs and kinds, `toolTitle`, `toolKind`, and a human-readable `description`. The description includes the tool title and kind, then the command and directory for shell requests, paths for edits, deletes, and moves, the URL for fetches, or a sanitized input summary when structured details are unavailable. Additional shell inputs, including sandbox overrides, appear on an `Input:` line. Unrecognized kinds use `other`. The summary escapes terminal control characters. It redacts values under credential-like field names and values of credential-like long options, either in a `--token=…` string or as the list item after `--token`. Short options such as `-p` and options inside a longer string stay as they are. For a non-empty array of string arguments, the Command line joins arguments with spaces and uses POSIX single quotes where needed. It redacts credential-like long options before quoting. Array commands are display-only, so `--include-action` omits the action and the relay cannot grant them. Empty arrays and arrays with non-string elements use the input summary. The caller sees the exact string command and URL: a secret inside them, such as an `Authorization: Bearer …` header, `--token=…`, `password=…`, or a `?token=…` query parameter, appears unredacted in the description, and the tool title can carry the same text. The caller needs the exact command to decide on the grant. `--include-action` returns it in `action.command`, complete unless `action.truncated` is `true`. Oversized details carry a `[truncated]` marker. If Taube cannot identify a subject, it cancels the request and fails the dispatch with `permission_required`.

A caller can add `--include-action` to receive `action.command` and `action.cwd` for supported Codex and Claude shell requests. A Bash action requires an explicit working directory. Claude Bash requests that omit it remain visible with an unknown directory. They can also include `action.title` and `action.description`. Taube applies the Bash input rules if the resolved entry carries the `claude-shell-input` quirk or the adapter’s ACP `agentInfo.name` matches an overlay entry’s `agentInfoNames` for that quirk. A long command ends in ` [truncated]` and has `action.truncated: true`. For supported edit requests, `action.paths` lists up to eight sanitized paths from ACP locations or the file input. Long paths carry the same marker, and `action.pathsOmitted: true` indicates additional paths. These live details stay in the worker until the request ends and are omitted from turn history. The caller receives edit paths without file contents or diffs.

Submit the ID of the specific option authorized by the caller. An adapter that offers `allow_once` requires an explicit selection. A reject option also goes back to ACP as the selected ID. To return ACP cancellation, use the second command instead.

```sh
taube sessions permission "$session_id" "$request_id" --option "$option_id"
taube sessions permission "$session_id" "$request_id" --cancel
```

Taube supports ACP’s once and always options for both allow and reject. A request can offer up to 12 unique option IDs. Each ID must start with an ASCII letter or digit. The remaining characters can also include dots, colons, underscores and hyphens. The maximum length is 96 characters. Taube cancels unsupported requests.

A successful decision prints `{"accepted":true}`. Each request accepts one decision and expires after 60 seconds. Its pending-list entry includes `expiresAt`, the UTC expiry time in ISO 8601 format. Using `--cancel` or letting the request expire fails the dispatch with `permission_required`. If the caller gets no receipt, delivery is uncertain. Check the pending list and dispatch status before acting again.

If the caller selects a `reject_once` or `reject_always` option and the adapter ends that turn with `cancelled`, Taube records `failed` with exit code 1, `failure.code: "permission_rejected"`, and any available `failure.toolKind`, `failure.toolTitle`, and `failure.toolName`. If the adapter continues the turn, it can finish normally. An explicit `taube sessions stop` records `interrupted` with exit code 130.

The runner keeps pending requests in memory. An aborted or finished dispatch cannot accept a decision. Older runners and dispatches in the `deny` permission mode have no permission channel.

If a permission descriptor remains after the worker stops, Taube reports that the worker is no longer running when it can confirm this.

Permission commands report invalid session IDs and unavailable channels. They also report unknown or expired requests and options the request did not offer.

If the permission channel is unavailable, `taube sessions permissions ID --report-finished` checks the job record. Taube prints `{"finished":true}` for a finished job in the same caller and dispatcher scope. Claude Code uses this result to tell you the job is finished.

### Review a delegated permission in Claude Code

Use the native Taube plugin in the Claude Code terminal. This workflow uses terminal mods tested with Claude Code 2.1.335. Start an authorized job in caller mode.

```sh
taube dispatch TARGET --detach --permission-mode caller --prompt "…"
```

Enter `/taube-permissions SESSION_ID` with the ID from the registration receipt. If you set a custom dispatcher, enter its ID after the session ID. Run both commands in the same calling conversation. They need the same Taube home and a compatible `taube` executable on PATH.

Run the slash command again for the next request. Closing the pane leaves the request pending. The worker refuses late decisions after the request expires or the job stops.

Codex exposes input and elicitation requests to its app-server client. Grok Build renders question and MCP elicitation cards. Their Taube plugins and the standalone skills document the CLI workflow. A custom caller can poll and submit decisions with the CLI under its own host policy.

The plugin runs the permission commands through Claude Code’s Bash tool. It polls `taube sessions permissions` about every 15 seconds and sends each decision with `taube sessions permission`. Without an allow rule, Claude Code asks for approval on every poll. Add both rules to the calling session’s Claude Code settings, for example `.claude/settings.json` in the project. The same applies when a Claude Code session runs these commands itself.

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

The first rule covers the poll and the second covers the answer. They allow the Taube commands only. A grant through the pane still needs the caller’s Bash policy to allow the delegated command and Claude to authorize `mcp__taube__grant_once`. With the second rule, the calling session can also send a decision from its own Bash tool without a prompt.

The pane shows the request description. For a shell grant, it requires the complete command and its directory. The plugin can grant Codex shell requests. The current Claude adapter omits the directory for Bash requests. You can refuse or cancel those in the pane or answer them through the CLI.

In manual or accept-edits mode, the pane shows the option IDs. Select an offered one-time grant or refuse the request. In Auto mode, a Bash denial refuses the request. An unresolved check opens the pane. An allow can proceed directly when there is exactly one offered one-time grant. Other modes refuse grants.

Claude checks its Bash policy against the exact command without executing it. For example, your policy can allow a specific `git push` and deny `gh pr create` in the same directory. The check consults rules and mod checks. Classic PreToolUse hooks and the Auto classifier run on the delegated grant tool when called for by the host. The plugin refuses a grant if a classic PreToolUse or PermissionRequest hook in the effective settings could match Bash. Policies supplied elsewhere at execution time need to cover the delegated grant tool.

Each grant also needs `mcp__taube__grant_once` authorization for that command, directory, session, request and option. Claude can deny this tool after you select an option. The plugin checks Bash policy again after the grant tool returns. Each grant authorizes one ACP operation.

The delegated shell’s absolute working directory must match the calling Claude session’s current directory. Claude’s native Bash policy check has no directory override. A separate Git worktree or subdirectory receives a refusal even if the caller allows the exact command. Start the caller in the delegated shell directory to use this relay there.

This handoff requires an ACP permission request. A question in the child’s assistant text is part of the conversation. GitHub sign-in and repository permissions are separate requirements for external writes.

After a caller-mode run fails with `permission_required`, use `taube sessions continue SESSION_ID` if the adapter supports loading that run. Review any requests against the new run’s ID.

[CLI reference](cli.md) · [Configuration](configuration.md)
