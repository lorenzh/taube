# Getting started

This guide leads from installation to a first dispatch and its result. A dispatch sends one instruction to another coding agent and brings the answer back.

You need Node.js 22.13 or later and npm. Sign in to each agent you want to hand work to. Each agent uses its own sign-in.

There are two ways to use Taube.

- [Inside your agent](#use-taube-inside-your-agent): install a plugin and ask in plain words. Your agent runs the commands.
- [From the CLI](#use-the-cli-directly): run `taube` yourself in a shell or script.

## Use Taube inside your agent

### 1. Install the plugin

Install Taube where you type your prompts.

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

Start a new session in your agent so that it loads the plugin. Each plugin brings five skills. Your agent picks the right one for your prompt.

| Skill | What your agent does with it |
| --- | --- |
| `taube-dispatch` | Starts jobs, handles permission requests and collects results from new or existing runs. |
| `taube-orchestrating` | Splits a task among parallel agents and verifies their results. |
| `taube-cross-family-review` | Asks another model family to review a change and rechecks the fixes. |
| `taube-workflow` | Authors, validates and runs workflow files. |
| `taube-docs` | Looks up commands, flags and follow-ups offline. |

### 3. Ask for a dispatch

Talk to your agent as before. Mention Taube and the agent you want.

> Use Taube to ask Claude Code to review my changes for regressions. Give me the findings here with file names and line numbers.

Your agent sends the prompt to Claude Code, waits for the review and reports the findings in your conversation. That is the first dispatch and its result.

More prompts to try:

| You want | Ask your agent |
| --- | --- |
| A second opinion | “Use Taube to let Grok review this diff. Fix what it finds, then ask it to check again.” |
| Parallel work | “Split this refactoring into three jobs and run them with Taube, each in its own worktree.” |
| To compare agents | “Send this bug to Codex, Claude and Grok as one Taube group and compare their answers.” |
| A follow-up | “Tell the Taube job `review` to also check the migration tests.” |
| A status | “Which Taube jobs are still running? Collect the finished results.” |

### 4. Watch the jobs

Open Taube Monitor in a second terminal to follow the jobs while they run. It needs Bun 1.4.2 or later.

```sh
npx @losoft/taube-monitor
```

Add `--demo` to try it with sample sessions.

## Use the CLI directly

The plugins call the `taube` CLI for you. Use it directly in scripts or to check your setup. The examples use `npx`, which needs no install. See [Installation](installation.md#install-the-cli-globally) for a global install.

### 1. List the targets

```sh
npx --yes @losoft/taube surfaces
```

The output is JSON. Each entry in `targets` is an agent Taube can see on this machine. Use its `id` as `TARGET` in the next steps.

### 2. Check the sign-in

```sh
npx --yes @losoft/taube auth check TARGET
```

The check sends no prompt. It exits 0 when the target is signed in or needs no sign-in, and 1 when it is not signed in. To sign in, use the target's own CLI.

### 3. Send the first dispatch

Run the dispatch from your project directory. In a plain shell, include both caller flags to identify your terminal session. Inside a coding agent that Taube detects, omit both flags to avoid `caller_conflict`.

```sh
npx --yes @losoft/taube dispatch TARGET --prompt 'Summarize this repository.' \
  --caller-harness shell --caller-session-id quick-start
```

Taube streams the reply in your terminal. The command exits 0 when the agent finished its turn.

By default Taube cancels permission requests of the target, so a task that edits files or runs commands can fail with `permission_required`. See [Authentication and permissions](permissions.md) before you hand over such a task.

### 4. Read the result as JSON

Add `--output json` to get one JSON object when the dispatch ends.

```sh
npx --yes @losoft/taube dispatch TARGET --prompt 'List the changed files.' --output json \
  --caller-harness shell --caller-session-id quick-start
```

The object includes `sessionId`, `status`, `exitCode` and the answer in `text`. Keep the `sessionId`. It is the Taube ID for later commands.

### 5. Run a job in the background

Add `--detach` and give the job a name with `--request-id`. The command prints a receipt and returns. Collect the answer with `sessions wait`.

```sh
npx --yes @losoft/taube dispatch TARGET --detach --request-id first --prompt 'Summarize this repository.' \
  --caller-harness shell --caller-session-id quick-start
npx --yes @losoft/taube sessions wait --dispatcher shell:quick-start --request-id first --include-result
```

The caller pair gives the job the dispatcher `shell:quick-start`. The wait selects that dispatcher to find the name. Each returned session has a `status`, an `exitCode` and the answer in `result.text`. A request ID stays reserved while its session record exists, so choose a new name for each job.

### 6. Look at the jobs and the conversation

```sh
npx --yes @losoft/taube sessions --dispatcher shell:quick-start --output text
npx --yes @losoft/taube sessions turns --dispatcher shell:quick-start --request-id first
```

The first command lists the jobs of that dispatcher. The second prints the prompts and answers of one job.

## Try it without an agent

The package installs a local test adapter that echoes the prompt. It uses no model, credentials or network. See [Test with a local ACP adapter](test-adapter.md).

## Where to go next

| You want to | Read |
| --- | --- |
| Understand session, run, turn, dispatcher and caller | [Concepts](concepts.md) |
| Let a job edit files or run commands | [Authentication and permissions](permissions.md) |
| Run several jobs at once or compare agents | [Parallel jobs and groups](parallel-jobs.md) |
| Collect detached workflow results and handle permission requests | [Detached workflow supervision](../../taube-workflow/SKILL.md#supervise-detached-workflows) |
| Send another prompt or redirect a running agent | [Follow-ups and interrupts](follow-ups.md) |
| Pick up a finished, failed or interrupted run | [Resume a native session](resume.md) |
| Set a default model, effort or permission mode | [Configuration](configuration.md) |
| Run jobs on another machine | [**Experimental**](remote-hosts.md#remote-hosts) remote hosts |
| Look up a command, flag or exit code | [CLI reference](cli.md) |
| Fix an error | [Troubleshooting](troubleshooting.md) |
