---
name: taube-dispatch
description: Start Taube coding jobs and send follow-up prompts. Use when asked to start or launch a Taube job, dispatch or delegate work through Taube, use Taube with Codex, Claude Code, or Grok, send a prompt with a Taube session or alias, or resume a Taube run. German examples include „mit Taube starten“ and „Starte einen Taube-Job“. Use when orchestrating-agents or orchestrate-agents starts, or when the user asks to coordinate agents in parallel and the dispatch tool is still open.
---

# Dispatch coding agents with Taube

Find available coding agents and send an authorized task to the chosen agent.

**Before sending a prompt, check the installed Taube CLI and use the target or existing conversation the caller selected.**

## 1. Discover the dispatch surface

Before the first delegation, check which dispatch tool the user selected. If the user selected Taube, use Taube. If the tool is unspecified, check Taube availability and ask which tool to use before starting any jobs.

Use the same Taube home for discovery, dispatch, and follow-up commands. For a custom store, run `taube --print-home` with the selected CLI invocation and set `LOSOFT_TAUBE_HOME` to the reported absolute path for subsequent calls. The default is `~/.taube`.

Run `command -v taube` in the host shell to check PATH. If found, check `taube --version` and `taube --help` for the commands and flags the task needs. For dispatch and native follow-ups, check for `--caller-harness`, `--caller-session-id`, and `--print-home`. An old development link can have a different feature set from its version label. If compatible, run `taube surfaces`. If missing or incompatible, check `npx --yes @losoft/taube@latest --help` and use that invocation if it supports the required features. Taube requires Node.js 22.13 or later and npm. With a standalone `npx skills add` install, the `npx` command runs the CLI without a separate global install.

Run discovery before offering Taube as a dispatch surface. Report each supported target, effort option, and detected launcher from its JSON output. Limit a discovery request to reporting these capabilities.

Read `launcher.source` for the effective launch method and `authenticated` with `checkedAt` for the last known login. A null timestamp means authentication has never been checked. To refresh a built-in target’s login status on request, run `taube auth check <target>` with the CLI invocation selected above. When the user or orchestrator needs model choices, run `taube surfaces TARGET --models --cwd DIR` for one target or omit TARGET to query all adapters with the selected CLI invocation and the dispatch working directory. Offer the IDs in the target’s `modelIds` list. If the list is null, report its `modelError`. Use advertised `effortIds` when available. Otherwise obtain effort values from verified target information or the user. If discovery fails, report the failure.

Done when the orchestrator has the available choices or the reason discovery could not return them.

## 2. Dispatch the task

Use the target, working directory, and settings authorized by the user or the enclosing orchestration workflow. Write a self-contained brief with the task, relevant files, scope, and expected result.

Try dispatch, resume, and continue without caller flags first. On `caller_required` or `caller_ambiguous`, retry with `--caller-harness NAME --caller-session-id ID`. On a dispatch retry, reuse the same brief and request ID. Use the calling harness label and its actual conversation ID. For CI without conversations, use a stable job ID. If you have no caller ID, report the error. On `caller_conflict`, retry without both flags. Read `errorCode` with `--output json` or read the code in the stderr diagnostic.

An explicit `--dispatcher ID` takes precedence over `TAUBE_DISPATCHER` and Codex or Claude Code dispatcher defaults. If none applies, Taube uses the manual pair as `NAME:ID`. If the pair supplies the dispatcher, reuse it on resume and continue. For session lookup, pass the recorded dispatcher with `--dispatcher ID`. For a GitHub Actions job running Codex without a dispatcher, use this fallback after a caller detection error.

```sh
caller_id="$GITHUB_REPOSITORY/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT/$GITHUB_JOB"
taube dispatch codex --detach --request-id review --prompt-file review.md \
  --caller-harness codex --caller-session-id "$caller_id"
taube sessions wait --dispatcher "codex:$caller_id" --request-id review
```

Pass the brief on stdin to `taube dispatch <target> [--model ID] [--effort LEVEL] [--cwd DIR]` when using the compatible CLI on PATH. Otherwise, pass it on stdin to `npx --yes @losoft/taube@latest dispatch <target> [--model ID] [--effort LEVEL] [--cwd DIR]`. Use the CLI invocation selected during discovery throughout the task to avoid sending the brief twice.

For a short brief, use `--prompt TEXT`. For an existing UTF-8 text file, use `--prompt-file FILE`. When the caller needs a structured result, use `--output json` and read `status`, `exitCode`, `text`, and `error`. The output also includes the Taube `sessionId` and the adapter’s `acpSessionId`.

When a model or effort is selected, pass it explicitly. Omit an optional setting only when the target default is acceptable to the caller. If the target cannot select a required setting, report the limit and ask for a supported choice before dispatch.

Done when Taube has accepted the authorized brief or returned a dispatch error.

For parallel jobs, use `dispatch --detach` to get the registered session ID while the worker runs. Pass a unique `--request-id NAME` to each dispatch under the same dispatcher identity. Use `sessions send --request-id NAME` for a targeted follow-up. Wait for the whole batch with `sessions wait --request-id NAME1 --request-id NAME2 --include-result`. Check each record’s status, then read `result.text`. Its source is `final` when the adapter identified the last assistant message, or `transcript` when the reply may include progress. A missing result is null. A detached start returns a registration receipt; for a single foreground job use `dispatch --output json`. Use `sessions turns --request-id NAME` for earlier turns. Match a follow-up receipt's `messageId` to its turn, or check `messages` for queued or discarded delivery. Report `selection.confirmed` as the selected adapter option. When present, `reportedModel` identifies the concrete model reported for the turn.

## Check your sessions

Run `taube sessions` or `npx --yes @losoft/taube@latest sessions` to see the current dispatcher’s jobs. Use `--dispatcher ID` if the dispatch used a different dispatcher. Add `--status running` for active work or `--status finished` for all terminal outcomes. Read each record’s `status` and `exitCode` before reporting success. Use `--all` when the user asks for an overview across dispatchers. For a read-only request about existing results, collect from the original dispatcher and leave its jobs running.

For a new instruction in an existing conversation, use `taube dispatch --session ID --prompt TEXT` or `taube dispatch --alias NAME --prompt TEXT` when the installed CLI supports it. A new alias also needs a target. Alias lookup uses the caller conversation and invocation project.

A running adapter returns a queue receipt. A finished run loads its ACP conversation and returns the new run ID. If delivery is unknown, report it and retry only after checking the turn history.

On an older CLI, use `sessions send ID` for a running dispatch and `sessions resume ID` for a completed run. Save the new Taube ID after resume.

For a failed or interrupted run with an ACP ID, use `taube sessions continue ID --output json` in the same dispatcher scope. You can also select the source with `--request-id NAME`. At a terminal or with blank stdin, the agent checks partial work before continuing the original task. Supply a different instruction with `--prompt TEXT`, `--prompt-file FILE`, or piped text. Save the new Taube ID from the result. If the adapter cannot load the session, report the error.

When a running session needs context space, use `taube sessions compact ID`. Check the queued turn and the next reported `contextWindow` for its outcome. To clean up old local history, preview `taube sessions prune --older-than 30d` in the requested dispatcher scope. Add `--apply` when the user has authorized removal.

To handle the first completion in a known batch, use `taube sessions wait --any` with its session IDs or request names. Check every returned terminal record, then wait using only `pendingSessionIds` and `pendingRequestIds`.

When waiting for work, run `taube sessions watch --id ID --once` for one known Taube session or `taube sessions watch --once --status finished` for the next terminal outcome in the current scope. Leave the shell call open until it returns, then read the event’s `session.status` and `session.exitCode`. Use the continuous `taube sessions watch` form when the host can consume each JSON line as it arrives.

For an authorized editing task in Claude, `--accept-edits` requests Claude’s native edit mode. Commands may still need separate permission. If the job fails, inspect `failure.code`, `failure.toolKind`, and `failure.toolTitle` where present.

## 3. Report the result

For a foreground dispatch, read the result when the command exits. For a detached dispatch, wait for the session, check its terminal status and exit code, then read `response` when waiting with `--include-response`, or open `sessions turns` for the conversation. Use `--include-final-response` for the final assistant message. When `finalResponse` is null, use the turn history or the full recorded response. Report the result and the agent’s verification. Report failures with the available error or stop reason.

Done when the orchestrator has the result or the concrete reason the agent run failed.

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
