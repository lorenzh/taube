# Getting started

In this guide you install Taube and send a first task to another coding agent. Taube calls that a dispatch: one instruction goes out, the answer comes back.

You need Node.js 22.13 or later with npm. Sign in to every agent you want to hand work to. Taube uses that sign-in and has none of its own.

There are two ways to use Taube. If you're not sure, take the first one.

- [Inside your agent](#use-taube-inside-your-agent): install a plugin and ask in plain words. Your agent runs the commands.
- [From the shell](#use-the-cli-directly): run `taube` yourself, for example in a script.

## Use Taube inside your agent

### 1. Install the plugin

Install Taube in the agent you want to stay in. The others don't need it.

For Codex:

```sh
codex plugin marketplace add https://github.com/lorenzh/taube.git
codex plugin add taube@taube-plugins
```

For Claude Code:

```sh
claude plugin marketplace add https://github.com/lorenzh/taube.git
claude plugin install taube@taube-plugins
```

For Grok Build:

```sh
grok plugin install 'lorenzh/taube#plugins/taube' --trust
```

`--trust` confirms that you trust the plugin from this repository. For other agents, install the skills on their own with `npx skills add lorenzh/taube`. See [Installation](installation.md) for all options.

### 2. Start a new session

Your agent loads the plugin when a session starts, so open a new one. Every plugin comes with the same five skills. You don't have to remember them, your agent picks the one that fits your prompt.

| Skill | What your agent does with it |
| --- | --- |
| `taube-dispatch` | Starts jobs, handles permission requests and collects results from new or existing runs. |
| `taube-orchestrating` | Splits a task among parallel agents and verifies their results. |
| `taube-cross-family-review` | Asks another model family to review a change and check the fixes. |
| `taube-workflow` | Authors, validates and runs workflow files. |
| `taube-docs` | Looks up commands, flags and follow-ups offline. |

### 3. Ask for a dispatch

Write your prompt like you always do. Mention Taube and the agent you want to ask.

> Use Taube to ask Claude Code to review my changes for regressions. Give me the findings here with file names and line numbers.

Your agent asks Claude Code, waits for the review and shows you the findings in your chat.

More prompts to try:

| You want | Ask your agent |
| --- | --- |
| A second opinion | “Use Taube to let Grok review this diff. Fix what it finds, then ask it to check again.” |
| Parallel work | “Split this refactoring into three jobs and run them with Taube, each in its own worktree.” |
| To compare agents | “Send this bug to Codex, Claude and Grok as one Taube group and compare their answers.” |
| A follow-up | “Tell the Taube job `review` to also check the migration tests.” |
| A status | “Which Taube jobs are still running? Collect the finished results.” |

### 4. Watch the jobs

Open Taube Monitor in a second terminal. It lists your jobs and lets you read along while they run. It needs only Node.js 22.13 or later.

```sh
npx @losoft/taube-monitor
```

If you don't have any jobs yet, add `--demo` to look around with sample sessions.

## Use the CLI directly

Your agent calls the `taube` command for you. You can call it yourself in a script, or to check your setup. The examples use `npx`, so you don't have to install anything first. See [Installation](installation.md#install-the-cli-globally) for a global install.

### 1. List the targets

```sh
npx --yes @losoft/taube surfaces
```

The output is JSON. Each entry in `targets` is an agent that Taube can see on this machine. Pick one and use its `id` in place of `TARGET` in the next steps.

### 2. Check the sign-in

```sh
npx --yes @losoft/taube auth check TARGET
```

The check doesn't send a prompt. It exits with 0 when the target is signed in or needs no sign-in, and with 1 when it isn't signed in. To sign in, use the agent's own CLI.

### 3. Send the first dispatch

Run this from your project directory. In a plain shell, Taube needs both caller flags to know who is asking. Leave both out inside a coding agent that Taube detects, otherwise the command can fail with `caller_conflict`.

```sh
npx --yes @losoft/taube dispatch TARGET --prompt 'Summarize this repository.' \
  --caller-harness shell --caller-session-id quick-start
```

The reply appears in your terminal while it is written. The command exits with 0 when the agent finished its turn.

This first prompt only reads. If a task has to edit files or run commands, the agent may ask for permission. By default Taube cancels these requests, and the job can fail with `permission_required`. Read [Authentication and permissions](permissions.md) before you hand over such a task.

### 4. Read the result as JSON

For a script, add `--output json`. You then get one JSON object when the dispatch ends.

```sh
npx --yes @losoft/taube dispatch TARGET --prompt 'List the changed files.' --output json \
  --caller-harness shell --caller-session-id quick-start
```

The object includes `sessionId`, `status`, `exitCode` and the answer in `text`. Keep the `sessionId`. Later commands use it to find this job.

### 5. Run a job in the background

If you don't want to wait, add `--detach` and give the job a name with `--request-id`. The command prints a receipt and returns at once. Get the answer later with `sessions wait`.

```sh
npx --yes @losoft/taube dispatch TARGET --detach --request-id first --prompt 'Summarize this repository.' \
  --caller-harness shell --caller-session-id quick-start
npx --yes @losoft/taube sessions wait --dispatcher shell:quick-start --request-id first --include-result
```

Names only have to be unique within one dispatcher. That is the set of jobs that belong together. The two caller flags make it `shell:quick-start`, and `sessions wait` needs it to find the name.

In the output, each session has a `status`, an `exitCode` and the answer in `result.text`. A name stays taken as long as the record of its job exists, so use a new one for each job.

### 6. Look at the jobs and the conversation

```sh
npx --yes @losoft/taube sessions --dispatcher shell:quick-start --output text
npx --yes @losoft/taube sessions turns --dispatcher shell:quick-start --request-id first
```

The first command lists your jobs. The second prints the prompts and answers of one of them.

## Try it without an agent

Taube comes with a test adapter that sends your prompt back as the answer. It uses no model, credentials or network. See [Test with a local ACP adapter](test-adapter.md).

## Where to go next

| You want to | Read |
| --- | --- |
| Understand session, run, turn, dispatcher and caller | [Concepts](concepts.md) |
| Let a job edit files or run commands | [Authentication and permissions](permissions.md) |
| Run several jobs at once or compare agents | [Parallel jobs and groups](parallel-jobs.md) |
| Collect detached workflow results and handle permission requests | [Detached workflow supervision](workflow.md#supervise-detached-workflows) |
| Send another prompt or redirect a running agent | [Follow-ups and interrupts](follow-ups.md) |
| Pick up a finished, failed or interrupted run | [Resume a native session](resume.md) |
| Set a default model, effort or permission mode | [Configuration](configuration.md) |
| Run jobs on another machine | [**Experimental**](remote-hosts.md#remote-hosts) remote hosts |
| Look up a command, flag or exit code | [CLI reference](cli.md) |
| Fix an error | [Troubleshooting](troubleshooting.md) |
