---
name: taube-docs
description: Offline Taube CLI and plugin reference. Use when someone asks how to install Taube, choose commands or flags, identify session IDs, interpret a result, or follow up on a running, completed, or failed dispatch.
---

# Taube documentation

Answer usage questions from the guides bundled with this skill. Open them relative to this file. You can read them offline without a checkout or an installed CLI.

| Question | Guide |
| --- | --- |
| How do I install the CLI, a host plugin, or a standalone skill? | [Installation](references/installation.md) |
| What commands, flags, scopes, output fields, and exit codes does Taube support? | [CLI reference](references/cli.md) |
| How do I find launchers, models, and authentication status? | [Surface discovery](references/discovery-notes.md) |
| How do I resume a completed run or continue a failed one? | [Native session follow-ups](references/resume.md) |

## Which ID goes where?

- A **Taube session ID** identifies one run. Listings call it `id`. Receipts and foreground results call it `sessionId`. Use this value for a positional `ID`.
- A **request ID** is an optional name the caller chose for a job. Pass it with `--request-id NAME` in the original dispatcher scope.
- An **ACP session ID** (`acpSessionId`) identifies the adapter’s native conversation. Taube reads it from the selected run when loading that conversation.
- A **dispatcher ID** groups jobs and scopes request IDs. Use `--dispatcher ID` to select that scope. A **caller identity** records the harness and conversation that invoked a dispatch, resume, or continue. A **message ID** identifies one queued follow-up in the turn history.

Try dispatch, resume, and continue without caller flags. If Taube returns `caller_required` or `caller_ambiguous`, supply the calling harness and its actual conversation ID with `--caller-harness NAME --caller-session-id ID`. Use a stable job ID in automation without conversations. See [caller and dispatcher rules](references/cli.md#identify-the-calling-conversation).

Use the same pair with `sessions list` or `sessions turns` to query saved work for a specific conversation across dispatchers. See [read sessions by caller](references/cli.md#read-sessions-by-caller).

## Which follow-up command applies?

| Source status | Command | What happens |
| --- | --- | --- |
| `running` | `taube sessions send ID --prompt TEXT` | Queues another turn on the same runner. Match the receipt’s `messageId` in `sessions turns ID` to check delivery. |
| `completed` | `taube sessions resume ID --prompt TEXT` | Loads the native conversation for a new instruction. |
| `failed` | `taube sessions continue ID` | Loads the native conversation to check partial work and finish the task. An optional prompt replaces that instruction. |
| `interrupted` | `taube sessions turns ID` | Inspect the recorded turns. Resume and continue both reject this status. |

Resume and continue need a recorded ACP session ID and an adapter that can load it. Keep the new Taube ID for the next follow-up.

## Check the local CLI

Use `command -v taube` and `taube --version` to identify a local install. Check the command and flags in `taube --help`. For example, a development symlink reporting 0.1.7 can support `sessions wait --any --include-result` yet lack `sessions continue`. If a command or flag is missing, check `npx --yes @losoft/taube@latest --help` when npm is available. For an offline question, describe the feature from the bundled guide and identify any local limitation.

Use the original Taube home for follow-ups. For a custom store, use its absolute path in `LOSOFT_TAUBE_HOME`. Run `taube --print-home` to check the resolved path.
