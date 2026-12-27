# Authentication and permissions

This guide covers two things: whether a target is signed in, and what it may do without asking.

- To check a login, use [`taube auth check`](#check-the-login).
- To pick the right access for a job, start with [Choose a session mode and a permission mode](#choose-a-session-mode-and-a-permission-mode).
- To let one command through, see [Allow a tool or command up front](#allow-a-tool-or-command-up-front).
- To answer requests while a job runs, see [Answer a live permission request](#answer-a-live-permission-request).

## Check the login

```sh
npx @losoft/taube auth check codex
```

Replace `codex` with any target Taube can dispatch to, such as `claude`. To sign in, use the CLI of the target.

| Result | Exit |
| --- | --- |
| `authenticated` or `not_required` | 0 |
| `unauthenticated` | 1 |
| A session opens, but the login can't be verified: `authenticated: null` and `state: "unknown"`, with a note on stderr | 0 |
| Timeout or another check error, with the reason on stderr | 1 |

The JSON result has `target`, `authenticated`, `state`, `method` and `checkedAt`.

### How the check works

Taube starts the target as a dispatch from the current directory would. It never sends a prompt. If the adapter advertises `auth/status`, Taube asks for that and waits up to 5 seconds for a status update if the reply is unknown. If the adapter doesn't have it, or the status stays unknown, Taube tries to open an ACP session with no MCP servers.

A local check has 30 seconds once the launcher is resolved. Use `taube auth check TARGET --host NAME` to check an installed adapter on a remote host. There the deadline includes resolving the launcher.

### The last known login

`taube surfaces` shows the last observed `authenticated` value and its UTC time, `checkedAt`. A new target starts with `authenticated: false` and `checkedAt: null`. That means it still needs a check.

After a failed check, the earlier observation stays visible under `previous`, and the adapter is left out of automatic placement.

Dispatches update the value too. A completed turn records `authenticated: true` with a new time. If the adapter returns ACP error `-32000` (authentication required), Taube records `false`.

### Environment variables for the adapter

Some adapters need the path of an installed CLI. The `x-taube.envFromPath` field of a registry entry maps an environment variable to an executable name. If the variable is unset and the executable is on `PATH`, Taube fills it before it starts the adapter. The bundled Codex entry sets `CODEX_PATH` from `codex`, and the bundled Pi entry sets `PI_ACP_PI_COMMAND` from `pi`.

## What happens by default

An adapter can ask for permission before it runs a tool, with an ACP permission request. By default, Taube cancels such a request and the dispatch fails.

The foreground JSON and the saved record then have `failure.code: "permission_required"` and the tool action or kind, if available. `failure.toolName` (for example, `Bash`) is there only if the adapter supplied a valid tool name. Taube never derives it from the command or title. For a detached job, read the same fields with `sessions wait`.

Taube's `deny` policy can cancel only requests the adapter sends. The target controls the permissions of its built-in tools, and the Auto mode of the calling host doesn't apply to it. The calling host still controls access to the provider and to local session files. Taube supplies no ACP file or terminal operations.

### Turn edits on or off

`--accept-edits` and `--no-accept-edits` ask for a session mode of the adapter. Taube checks that the mode is active before it sends the prompt.

| Recorded registry or managed launcher | On | Off |
| --- | --- | --- |
| `claude-acp` | `acceptEdits` accepts edits and still prompts for Bash. | `default` restores normal permission checks. |
| `codex-acp` | `workspace-write` permits workspace writes and sandboxed shell commands without an ACP permission request. | `read-only` permits sandboxed read commands without approval. |

These two modes are known only for launchers recorded as registry or managed. For other launchers, including PATH and custom argv, `--accept-edits` needs a mode with the exact name `acceptEdits` that the adapter advertises and confirms. `--no-accept-edits` fails, because Taube knows no safe mode for them. Such launchers can't serve a workflow step that requires read-only mode.

If there is no mapping or the mode isn't advertised, you get `mode_unavailable`. If the confirmation is missing or conflicting, you get `mode_unconfirmed`. Both happen before the prompt.

With `--detach`, the CLI can exit 0 with a receipt before the worker has checked the session mode. Use `sessions wait` to see how the run ended.

## Session mode and permission mode

The two sound alike but control different things.

- `--permission-mode deny|caller` is Taube's own policy. It decides who answers an ACP permission request. `deny` cancels it. `caller` gives the calling agent up to 60 seconds to answer each request.
- `--session-mode ID` selects a mode of the adapter, which the adapter applies inside its own session. For example, `--session-mode plan` asks Claude for its plan mode. Taube records `sessionMode.requested` and `sessionMode.applied`.

A session mode doesn't replace the permission mode. Even if the adapter's mode permits edits, `deny` still cancels the ACP permission requests the adapter sends. In the configuration the key is `sessionMode`, and `taube config list --effective` reports it under that name.

`--mode ID` is the deprecated name of `--session-mode ID`. It does the same and prints a warning on stderr. It stops working in a later release. If you pass both with different values, the command fails.

## Choose a session mode and a permission mode

First read `modeIds` from `taube surfaces TARGET --models` in the job directory. Taube can't add a mode that the adapter doesn't advertise. Grok Build has no session modes, so choose another target when you need a specific one. Remote runs require `--permission-mode deny`.

| Job | Adapter session mode | Taube permission mode | Reason |
| --- | --- | --- | --- |
| Write code in a dedicated worktree | Claude `auto` or Codex `agent` | `caller` | Routine local work goes on, and an authorized caller handles the exceptions. A worktree separates edits but can't contain network or filesystem access. |
| Read-only review or research | Claude `plan` or Codex `read-only` | `deny` | The adapter is restricted and unexpected requests are cancelled. Clear configured allowances with `--no-allow`. |
| A person decides each request | `default` where advertised | `caller` | Clear allowances and keep the person available for every ACP request. Actions the adapter permits internally never reach Taube. |
| Avoid for delegated work | `bypassPermissions` or `agent-full-access` | Neither policy restores the adapter's checks | A tool can act without asking Taube. |

For a review, for example, check the advertised modes and then run `taube dispatch codex --session-mode read-only --permission-mode deny --no-allow --prompt-file review.md`. If the job must not write under any circumstances, also restrict access at the filesystem or sandbox level.

### Check the mode that was applied

**Verify each requested mode.** If the adapter doesn't advertise it, the run can continue with the adapter's default. After dispatch, compare `sessionMode.applied` with `sessionMode.requested` in the session record. A detached receipt comes too early for that, so read the record with `taube sessions watch --id ID` or `taube sessions wait ID`.

If the applied mode differs or is unknown, report both values. Stop before you rely on that access or start dependent work.

### What the caller will see

| Writer | If the action exceeds the mode's limits |
| --- | --- |
| Claude `auto` | A classifier blocks the action and no request reaches you. The agent may continue. Ask it to stop and report any blocked step. |
| Codex `agent` | The agent can ask for approval, for example for network access or writes outside the workspace. Keep a permission waiter active. A request without an answer expires after 60 seconds and can fail the job with `permission_required`. |

For Claude, write each authorized outward action with its exact destination into the brief, along with clear boundaries. If an action is blocked, review it separately with the user.

For a command that the job repeats, an exact allowance such as `--allow 'execute:bun test'` can approve a matching ACP request on this run and on follow-ups that inherit it. It can't override a classifier block. Avoid broad patterns.

Claude Auto needs a supported model and can fall back to manual approval. Classifier calls can use billable tokens and don't guarantee safety. Claude can start asking again after three consecutive blocks or twenty in total. We haven't verified whether those requests reach Taube, so keep the waiter active even if nothing arrives at first.

In [one seven-agent comparison](https://github.com/lorenzh/taube/issues/385), Claude `acceptEdits` with `caller` sent 366 requests in about 28 minutes, with about 52 minutes of combined waiting. With `auto` and `caller`, a comparable batch sent zero in about 40 minutes. The comparison counted requests, not tokens. In the follow-up sample, none of 30 Codex `agent` sessions working inside the workspace requested approval. That sample did not exercise actions outside the sandbox.

## Allow a tool or command up front

An allowance answers a matching ACP permission request for you, so nobody has to be there. Prefer a narrow command:

```sh
taube dispatch codex --allow 'execute:bun run check' --prompt 'Fix the type errors.'
```

During a prompt, Taube selects the first `allow_once` option of a matching request and records the allowance in the permission event. All other requests follow the permission mode. `--accept-edits` is a setting of the adapter and grants no Taube allowance.

### Allow a kind of tool

The kinds are `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode` and `other`. A bare kind such as `--allow edit` grants the entire ACP tool kind, **without a path check**.

### Allow a command by pattern

`execute:PATTERN` grants shell commands. Quote the pattern, so your shell passes an asterisk on to Taube. Each `*` matches any characters, and the pattern must cover the whole command. Keep it narrow: `node --test*` also matches `node --test --require=extra.js`.

These requests never match a pattern:

- Commands with a newline, semicolon, ampersand, pipe, angle bracket, dollar sign, backtick or parenthesis.
- Argument arrays with an empty word, or with whitespace or control characters inside a word. Taube joins other arrays with single spaces.
- Commands outside the session directory. The request must report an absolute directory inside it. Taube resolves symlinks in both paths first, and a path that can't be resolved doesn't match.
- Claude Bash requests with background or sandbox-override inputs.

Claude Bash can leave out the directory and add a timeout or description. Taube then assumes the session directory. It can't check the shell's actual directory after an earlier `cd`.

A run can track 1000 open tools at a time, also across queued messages. A completed or failed tool frees its slot. If a new tool needs a slot while all are taken, command patterns work only for the tools already tracked, for the rest of the run. Bare kinds still work.

### Allowances on follow-ups

A new run inherits the `allowances` of its source record. With any `--allow` option, your list replaces the inherited one. `--no-allow` clears all configured or inherited allowances. A message queued on a running session can't change the list, only repeat it in the same order.

## Answer a caller question

Some agents can ask you a question while they work. `callerTools` in the session JSON shows which of these tools the job has. Each one has its own availability:

- `ask_caller` asks for a choice or a text answer.
- `progress` reports the current phase.
- `brief` lets the agent read its instruction and the question history again after compaction.

If the job needs a tool, add `--require-caller-tool NAME`, once per tool. If one isn't available, the dispatch fails before the prompt with `required_tool_unavailable`.

### Start a job that can ask

This works with a qualified local Codex ACP 2.15.0 registry install. Start a fresh session with the default model, effort and session mode, no allowances and a live caller channel.

```sh
taube dispatch codex --installed-only --detach --permission-mode caller --no-allow \
  --require-caller-tool ask_caller --prompt 'Ask me which format to use before drafting the example.'
```

This profile supports only text and choices. Native `brief` is unavailable, and a loaded session can have `progress` alone. Check the capabilities again on each run. [External MCP registrations](configuration.md#connect-external-mcp-servers) are separate.

### Wait for a question and answer it

Use the session ID from the receipt and keep the original caller, dispatcher and Taube home. Run these two waits **concurrently**, so a [permission request](#answer-a-live-permission-request) doesn't expire while you think about a question.

```sh
taube sessions wait "$ID" --until-question
taube sessions permissions "$ID" --wait
```

When you get `questionPending: true`, read the context, recommendation and consequences. Then answer the open `question.id` in the form that matches its kind.

```sh
taube sessions questions "$ID"
taube sessions answer "$ID" --question-id "$QID" --choose B --comment "Matches the existing files"
taube sessions answer "$ID" --question-id "$QID" --text "Use JSON"
```

For several choices, separate the IDs with commas. Use `--other TEXT` if the question offers it. If the route supports attachments, fetch a file with `taube sessions attachment "$ID" "$ATT" -o downloads` and send files with `--attach FILE`, once per file. See [attachment limits and inline retrieval](cli.md#answer-a-callee-question).

Repeat the question wait until the run ends, then [collect the result](parallel-jobs.md#wait-and-collect-results) separately. The agent gets your answer as a tool result or as a follow-up marked `answersQuestionId`. If you lose the receipt of an answer, check the question history before you send the same answer and files again.

### Limits and deadlines

A session can ask up to three questions, one at a time. An open question [holds an execution slot](configuration.md#limit-concurrent-sessions).

By default, a question expires after five minutes. With `--question-deadline 30s` on dispatch, the live runner applies the agent's recommendation after 30 seconds without an answer. Use it only if you want that. The deadline can be 1 second to 15 minutes.

## Answer a live permission request

With `--permission-mode caller`, the calling harness answers each permission request of the job. Use it only if the policy of the harness allows it to delegate these decisions. The harness applies that policy to each request and gets the user's consent where it is required. Taube doesn't read the approval settings of the host. If the summary has too little detail for a decision, cancel the request.

```sh
taube dispatch codex --detach --permission-mode caller --prompt "Review the sample project."
taube sessions permissions "$session_id" --wait
```

Take the ID for `$session_id` from the receipt. Reuse the original Taube home, caller host, conversation ID and dispatcher for each permission command, and repeat any dispatcher or caller flags you passed to dispatch. The local OS account controls access to the channel credentials.

### Notice a pending request

- **Detached.** Poll with `taube sessions permissions ID --wait`, or watch for `permissionPending: true` with `taube sessions watch --id ID`.
- **Foreground.** The dispatch prints `taube sessions permissions ID` to stderr once per pending request. That is shorthand, so add the flags you need. In JSON mode, stdout still has a single result.

`sessions list`, `sessions watch` and `sessions turns` show `permissionPending: true` while a request waits. When none remain, the field is gone.

### Read the request

`sessions permissions` returns the list at once. With `--wait` it returns when a request arrives, or an empty list after 15 seconds. Each entry has:

- `requestId`, an opaque ID that you need for the answer
- `options` with the IDs and kinds the adapter offers
- `toolTitle` and `toolKind`. Kinds Taube doesn't know are `other`.
- `description`, a readable summary
- `expiresAt`, the UTC expiry time in ISO 8601 format

The description starts with the tool title and kind. Then it shows the command and directory for shell requests, the paths for edits, deletes and moves, or the URL for fetches. For anything else it has a summary of the input. More shell inputs, including sandbox overrides, are on an `Input:` line. Terminal control characters are escaped, and details that are too long end in `[truncated]`.

If Taube can't tell what a request is about, it cancels the request and the dispatch fails with `permission_required`.

#### Secrets in a request

**The caller sees the exact command and URL.** It needs them to decide. A secret inside them, such as an `Authorization: Bearer …` header, `--token=…`, `password=…` or a `?token=…` query parameter, appears unredacted in the description. The tool title can have the same text, and `--include-action` returns the command in `action.command`.

Taube redacts secrets only in input summaries and in commands sent as an argument array:

- values under field names that look like credentials
- values of long options that look like credentials, as `--token=…` or as the list item after `--token`

Short options such as `-p`, and options inside a longer string, stay as they are.

#### Commands sent as an array

For a non-empty array of strings, the Command line joins the arguments with spaces and adds POSIX single quotes where needed, after redaction. Such commands are for display only: `--include-action` leaves out the action, and the relay can't grant them. Empty arrays and arrays with other values use the input summary.

#### Structured details

Add `--include-action` to get an `action` object for supported requests:

- **Codex and Claude shell requests** have `action.command` and `action.cwd`, and can have `action.title` and `action.description`. The command is complete unless `action.truncated` is `true`. Then it ends in ` [truncated]`. The request must name its working directory. Claude Bash requests without one are still listed, with an unknown directory and no action.
- **Edit requests** have up to eight sanitized paths in `action.paths`, from ACP locations or the file input. Long paths have the same marker, and `action.pathsOmitted: true` means that there are more. You don't get file contents or diffs.

These details stay in the worker until the request ends and aren't saved in the turn history.

Taube applies the Bash input rules if the resolved registry entry has the `claude-shell-input` quirk, or if the adapter's ACP `agentInfo.name` matches an overlay entry's `agentInfoNames` for that quirk.

### Send the decision

Pass the ID of the option that the caller authorized. That includes `allow_once`: it is never the default. A reject option is also sent back as the selected ID. To return ACP cancellation instead, use the second command.

```sh
taube sessions permission "$session_id" "$request_id" --option "$option_id"
taube sessions permission "$session_id" "$request_id" --cancel
```

A successful decision prints `{"accepted":true}`. Each request takes one decision and expires after 60 seconds. If you get no such output, it is uncertain whether the decision arrived. Check the pending list and the dispatch status before you act again.

| What happens | Result |
| --- | --- |
| You use `--cancel`, or the request expires | The dispatch fails with `permission_required`. |
| You reject with `reject_once` or `reject_always` and the adapter cancels the turn | `failed` with exit code 1, `failure.code: "permission_rejected"` and, if available, `failure.toolKind`, `failure.toolTitle` and `failure.toolName`. |
| You reject and the adapter continues the turn | The run can finish normally. |
| You run `taube sessions stop` | `interrupted` with exit code 130. |

Taube supports the once and always options of ACP for both allow and reject. A request can have up to 12 options with unique IDs. An ID starts with an ASCII letter or digit, can also have dots, colons, underscores and hyphens, and has up to 96 characters. Taube cancels requests that don't fit.

### Change the permission mode later

Each run saves its mode as `permissionMode` in the session record. Follow-ups with `dispatch --session`, `dispatch --alias`, `sessions resume` and `sessions continue` inherit it. Older records without the field use `deny`. To change it for the new run, pass `--permission-mode caller` or `--permission-mode deny`. A message queued on a running session uses the mode of that session, and a different one is rejected.

### If a request can't be answered

Pending requests live in the memory of the runner. Once the dispatch has ended, it can't take a decision. Older runners and dispatches in `deny` mode have no permission channel.

The permission commands report invalid session IDs, unavailable channels, unknown or expired requests, and options that weren't offered. If the worker has stopped and Taube can confirm it, they say that the worker is no longer running.

To find out whether the job has finished, use `taube sessions permissions ID --report-finished`. If the channel is gone and the job has finished in the same caller and dispatcher scope, you get `{"finished":true}`. The Claude Code plugin uses this to tell you that the job is finished.

### Review a delegated permission in Claude Code

The Taube plugin can show these requests in the Claude Code terminal. This was tested with Claude Code 2.1.335. Start an authorized job in caller mode:

```sh
taube dispatch TARGET --detach --permission-mode caller --prompt "…"
```

Then enter `/taube-permissions SESSION_ID` with the ID from the receipt, in the same conversation that started the job. If you set a custom dispatcher, add its ID after the session ID. Both commands need the same Taube home and a compatible `taube` executable on PATH.

The command waits for one request. Run it again for the next one. If you close the pane, the request stays pending. Once it has expired or the job has stopped, the worker refuses a decision.

Codex exposes input and elicitation requests to its app-server client, and Grok Build renders question and MCP elicitation cards. Their Taube plugins and the standalone skills describe the CLI workflow. Your own caller can poll and send decisions with the CLI under its own policy.

#### Stop Claude Code from asking on every poll

The plugin runs `taube sessions permissions` through Claude Code's Bash tool about every 15 seconds and sends each decision with `taube sessions permission`. Without an allow rule, Claude Code asks for approval on every poll. The same happens when a Claude Code session runs these commands itself. Add both rules to the settings of the calling session, for example `.claude/settings.json` in the project:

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

The first rule covers the poll, the second the answer. They allow only these Taube commands. A grant through the pane still needs your Bash policy to allow the delegated command and Claude to authorize `mcp__taube__grant_once`. **With the second rule, the calling session can also send a decision from its own Bash tool without a prompt.**

#### What you can grant in the pane

The pane shows the description of the request. To grant a shell command, it needs the complete command and its directory. That works for Codex shell requests. The current Claude adapter leaves out the directory for Bash requests, so you can only refuse or cancel those in the pane, or answer them through the CLI.

What happens depends on the mode of the calling session:

- **Manual or accept-edits.** The pane shows the option IDs. Select a one-time grant or refuse the request.
- **Auto.** If your Bash policy denies the command, the request is refused. If it allows the command and there is exactly one one-time grant, the grant can go ahead without the pane. If the check gives no clear answer, the pane opens.
- **Other modes** refuse grants.

The absolute working directory of the delegated shell must match the current directory of the calling Claude session, because Claude's Bash policy check can't use another one. A separate Git worktree or a subdirectory is refused, even if you allow the exact command. To grant commands there, start the caller in that directory.

#### How a grant is checked

Claude checks the exact command against its Bash policy without running it. For example, your policy can allow a specific `git push` and deny `gh pr create` in the same directory. The check covers rules and mod checks. Classic PreToolUse hooks and the Auto classifier run on the delegated grant tool when the host calls for them. If a classic PreToolUse or PermissionRequest hook in the effective settings could match Bash, the plugin refuses the grant. Policies that apply elsewhere at execution time need to cover the delegated grant tool.

Each grant also needs `mcp__taube__grant_once` authorization for that command, directory, session, request and option. Claude can deny this tool even after you select an option. The plugin checks the Bash policy again after the grant tool returns. One grant authorizes one ACP operation.

All of this needs an ACP permission request. If the agent only asks a question in its text, that is part of the conversation. For external writes, GitHub sign-in and repository permissions are separate requirements.

If a caller-mode run failed with `permission_required`, use `taube sessions continue SESSION_ID` if the adapter supports loading that run. Then review requests under the new run's ID.

[CLI reference](cli.md) · [Configuration](configuration.md)
