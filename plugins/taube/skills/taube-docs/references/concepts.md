# Concepts

The other guides use a handful of terms. Here is what they mean and how they belong together.

## The short version

You work in Claude Code and ask it to get a review from Codex. Claude Code is the **caller**, Codex is the **target**. Taube starts a small program that speaks for Codex, the **adapter**, and opens a **session**. That session is one **run**. Every prompt with its answer is a **turn**, and a run can have several.

To find your jobs again, you can give a run a name, the **request ID**. An **alias** names a whole conversation instead. The **dispatcher** is the set of jobs in which these names count, usually your current conversation. A **group** sends the same prompt to several targets. Everything is stored in the **Taube home**.

```text
caller (harness + conversation ID)
  └─ dispatcher (scope for request IDs, groups and lookups)
       └─ Taube session = one run of one target (Taube ID)
            ├─ adapter process, started for this run
            ├─ ACP session = the target's own conversation (acpSessionId)
            └─ turn 1, turn 2, ... (one prompt and its response each)
```

## Target, adapter and surface

A **target** is an agent Taube can dispatch to, such as Codex or Claude Code. You name it by its registry ID, for example `codex-acp`, or by a short target alias, for example `codex`. See [Targets and launchers](cli.md#targets-and-launchers) for the list.

An **adapter** is the program that speaks the Agent Client Protocol (ACP) for a target. Taube starts the adapter directly and talks to it over ACP. The command Taube uses to start it is the **launcher**. Each run gets its own adapter process.

A **surface** is a target that Taube finds on this machine. `taube surfaces` lists them in its `targets` array. Each entry shows the target ID, the launcher, the `availability` and the last authentication check. See [Surface discovery](discovery-notes.md).

## Session, run and turn

A **Taube session** is one **run**: one dispatch from its registration to its end. Its ID is the **Taube session ID**, or Taube ID. Listings call it `id`. Receipts and foreground results call it `sessionId`. A run has one status at a time.

| Status | Meaning |
| --- | --- |
| `queued` | The run waits for an adapter slot. See [Limit concurrent sessions](configuration.md#limit-concurrent-sessions). |
| `running` | The run has a slot and has not ended. |
| `completed` | The run ended normally. |
| `failed` | The run ended with an error. |
| `interrupted` | The run was stopped or cancelled, or its owner was lost. |

The filter `finished` matches `completed`, `failed` and `interrupted`.

An **ACP session** is the adapter's native conversation. Its ID is `acpSessionId`. A new dispatch opens a fresh ACP session. A resume or a continue starts a new run, with a new Taube ID, in the same ACP session. So one conversation can have several runs. Each run has its own journal, the recorded history of its turns. See [Resume a native session](resume.md).

A **turn** is one prompt and its response. A run starts with one turn. A follow-up with `sessions send` adds another turn to the same run. Turn numbers are local to the run.

The word queued has two meanings. A **queued session** waits until fewer agents are running. A **queued message** waits until the running agent is ready to read it. Each queued message has a **message ID**, which the turn history shows next to the turn that carried it. See [Follow-ups and interrupts](follow-ups.md).

## Caller and dispatcher

The **caller** is the conversation that started a job, resumed it or continued it, together with the harness it runs in. A harness is the tool you type into, such as Claude Code. Taube detects it from the environment, for example from `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. In a plain shell or in automation you supply it with `--caller-harness NAME --caller-session-id ID`. Taube records it on the run as `caller`. See [Identify the calling conversation](cli.md#identify-the-calling-conversation).

The **dispatcher** is the set of jobs a run belongs to. Request IDs only have to be unique within it, and `taube sessions` lists only the runs of the current one by default. Taube takes the dispatcher from `--dispatcher ID`, then from `TAUBE_DISPATCHER`, then from the detected conversation ID as `codex:ID` or `claude:ID`, then from the manual caller pair as `NAME:ID`. See [Choose the dispatcher](cli.md#choose-the-dispatcher).

The two often look the same but aren't. The caller says who started the job. The dispatcher says which jobs a command can see. Two records can share a dispatcher and have different callers.

A dispatched agent receives its own Taube session ID as `TAUBE_DISPATCHER`. When it dispatches further work, its default list shows its direct children.

### Read sessions by caller

One conversation can start jobs in several dispatchers. To find all of them in the same Taube home, supply both caller flags exactly once. Use the full Taube session ID from the list for `ID`.

```sh
taube sessions list --caller-harness claude --caller-session-id "$CONVERSATION" --status running
taube sessions turns "$ID" --caller-harness claude --caller-session-id "$CONVERSATION"
taube sessions wait "$ID" --caller-harness claude --caller-session-id "$CONVERSATION" --exact
```

Leave out `--mine`, `--all` and `--dispatcher` here. An existing, unambiguous `--request-id NAME` also works for turns and wait. Use dispatcher scope to wait for registration. Aliases still require the matching project. Session watch by ID and control commands use dispatcher scope.

An empty scoped JSON list includes `outOfScope.sessions`, the number of records matching the status filter outside your scope, and `outOfScope.remote`, the subset with a recorded remote origin. Both can be zero. Confirm the scope before widening a search.

## Request ID and alias

A **request ID** is a name the caller chooses for one job with `--request-id NAME`. It is unique in its dispatcher scope and stays reserved while the session record exists. Use it in place of the Taube ID with `sessions wait`, `turns`, `send`, `stop` and `watch`. See [Coordinate parallel dispatches](parallel-jobs.md#coordinate-parallel-dispatches).

An **alias** is a name for a conversation, set with `dispatch --alias NAME`. It belongs to the calling harness, its conversation ID and the project root. The first dispatch with a new alias starts the conversation. Later dispatches with the same alias continue it and use its latest linked run. An alias cannot be combined with `--request-id` on dispatch. See [Send a prompt to an existing conversation](follow-ups.md#send-a-prompt-to-an-existing-conversation).

The short target names such as `codex` are also called aliases. They name a target, not a conversation.

## Group

A **group** sends the same prompt to two or more targets in the background, with one command. Each member is its own run. Group names are unique per dispatcher. Each member gets the request ID `GROUP.LABEL`. Select the members with `--group NAME` on `sessions list`, `wait` and `stop`. See [Send the same brief to a group](parallel-jobs.md#send-the-same-brief-to-a-group).

## Taube home

The **Taube home** is the directory where Taube stores session records, turn history, authentication results, `config.json` and `registry.json`. It defaults to `~/.taube`. Set `LOSOFT_TAUBE_HOME` to use another directory. Run `taube --print-home` to see the resolved path. Follow-up commands must use the same Taube home as the dispatch.

The turn history contains the full prompts and the visible replies. Your source code or other private material can be in there.

## Which ID goes where?

| ID | What it identifies | Where you pass it |
| --- | --- | --- |
| Taube session ID (`id`, `sessionId`) | One run | As the positional `ID` of `sessions` commands, or with `dispatch --session ID` |
| Request ID (`requestId`) | One job, named by the caller | `--request-id NAME` in the original dispatcher scope |
| Alias | One conversation of this caller and project | `--alias NAME` |
| ACP session ID (`acpSessionId`) | The adapter's native conversation | Nowhere. Taube reads it from the run when it loads the conversation. |
| Dispatcher ID | A scope of jobs | `--dispatcher ID` or `TAUBE_DISPATCHER` |
| Caller pair | The invoking harness and conversation | `--caller-harness NAME --caller-session-id ID` |
| Message ID (`messageId`) | One queued message | Nowhere. Match it in `sessions turns` to check delivery. |
| Group name | The members of one group dispatch | `--group NAME` |

[**Experimental**](remote-hosts.md#remote-hosts). A remote run's ID belongs to its host. Pass the receipt's `host` as `--host NAME` with it.

[Getting started](getting-started.md) · [CLI reference](cli.md)
