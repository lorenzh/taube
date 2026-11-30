---
name: taube-dispatch
description: Taube dispatch surface for agent orchestration. Use when orchestrating-agents or orchestrate-agents looks up available dispatch surfaces, or when the user asks to delegate coding work to Codex, Claude Code, Grok, or Cursor through Taube.
---

# Dispatch coding agents with Taube

Find available coding agents and send an authorized task to the chosen agent.

**Use current dispatch capabilities and verify the requested model and effort before sending a brief.**

## 1. Discover the dispatch surface

Run `taube surfaces` in a shell before offering Taube as a dispatch surface. Report each supported target, effort option, and detected launcher from its JSON output. Limit a discovery request to reporting these capabilities.

Treat launcher detection as a PATH check and authentication as unverified. Obtain concrete model IDs and effort values from verified target information or the user. If `taube` is missing or discovery fails, report the failure.

Done when the orchestrator has the available choices or the reason discovery could not return them.

## 2. Dispatch the task

Use the target, working directory, and settings authorized by the user or the enclosing orchestration workflow. Write a self-contained brief with the task, relevant files, scope, and expected result.

Pass the brief on stdin to `taube dispatch <codex|claude|grok|cursor> [--model ID] [--effort LEVEL] [--cwd DIR]`. When a model or effort is selected, pass it explicitly. Omit an optional setting only when the target default is acceptable to the caller. If the target cannot select a required setting, report the limit and ask for a supported choice before dispatch.

Done when Taube has accepted the authorized brief or returned a dispatch error.

## 3. Report the result

Wait for the command to exit. Report the result and any verification the agent provides. If the command fails, report its error and treat the task as unfinished.

Done when the orchestrator has the result or the concrete reason the agent run failed.

## Example

For a read-only Claude Code review using target defaults, confirm `claude` in `taube surfaces`, then pass the brief to Taube.

```sh
taube dispatch claude --cwd "$PWD" <<'BRIEF'
Review the README for broken relative links. Return each link and its line number. Leave the files untouched.
BRIEF
```
