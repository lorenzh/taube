<p align="center">
  <img src="https://raw.githubusercontent.com/lorenzh/taube/main/docs/logo.svg" alt="Taube dove logo" width="128">
</p>

# Taube

[![npm](https://img.shields.io/npm/v/@losoft/taube)](https://www.npmjs.com/package/@losoft/taube)
[![CI](https://github.com/lorenzh/taube/actions/workflows/ci.yml/badge.svg)](https://github.com/lorenzh/taube/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/lorenzh/taube)](LICENSE)

**Taube lets your coding agents hand tasks to each other.**

Ask once in Codex, Claude Code or Grok Build. Your agent sends parts of the work to other agents and brings their answers back into the same conversation. *Taube* is German for dove: it carries the messages.

![You ask in Codex; Taube hands the task to Claude Code, Grok Build or another agent and brings the answers back](docs/how-it-works.png)

- **A second opinion.** Let another model family review what your agent wrote.
- **Parallel work.** Split a task among several agents, each in its own Git worktree.
- **In plain sight.** Watch every job live in [Taube Monitor](#watch-your-agents-in-taube-monitor).

**Website:** [taube.losoft.dev](https://taube.losoft.dev) has the manual, use cases and best practices.

**Jump to:** [Install](#install-in-your-agent) · [What to ask](#what-to-ask-your-agent) · [Taube Monitor](#watch-your-agents-in-taube-monitor) · [Supported agents](#supported-agents) · [Documentation](#documentation)

## Install in your agent

Install Taube where you type your prompts. You need Node.js 22.13 or later and npm. Sign in to each agent you want to hand work to.

### Codex

```sh
codex plugin marketplace add https://github.com/lorenzh/taube.git
codex plugin add taube@taube-plugins
```

Start a new Codex session. Ask in plain words, or type `$` and pick a skill such as `taube-dispatch`.

### Claude Code

```sh
claude plugin marketplace add https://github.com/lorenzh/taube.git
claude plugin install taube@taube-plugins
```

Start a new Claude Code session. Ask in plain words, or run a skill such as `/taube:taube-dispatch`.

### Grok Build

```sh
grok plugin install 'lorenzh/taube#plugins/taube' --trust
```

`--trust` confirms that you trust the plugin from this repository. Start a new Grok Build session. Ask in plain words, or run a skill such as `/taube-dispatch`.

### Other agents

Install the skills on their own with `npx skills add lorenzh/taube`. See [standalone skills](plugins/taube/skills/taube-docs/references/installation.md#install-standalone-skills) and the full [installation guide](plugins/taube/skills/taube-docs/references/installation.md#install-your-host-plugin).

## What to ask your agent

With the plugin installed, you talk to your agent as before. Mention Taube and the agent you want.

> Use Taube to ask Claude Code to review my changes for regressions. Give me the findings here with file names and line numbers.

Your agent sends the prompt to Claude Code, waits for the review and reports the findings in your conversation. More prompts to try:

| You want | Ask your agent |
| --- | --- |
| A second opinion | “Use Taube to let Grok review this diff. Fix what it finds, then ask it to check again.” |
| Parallel work | “Split this refactoring into three jobs and run them with Taube, each in its own worktree.” |
| To compare agents | “Send this bug to Codex, Claude and Grok as one Taube group and compare their answers.” |
| A follow-up | “Tell the Taube job `review` to also check the migration tests.” |
| A status | “Which Taube jobs are still running? Collect the finished results.” |

Each plugin brings five skills. Your agent picks the right one for your prompt.

| Skill | What your agent does with it |
| --- | --- |
| `taube-dispatch` | Starts jobs, handles permission requests and collects results from new or existing runs. |
| `taube-orchestrating` | Splits a task among parallel agents and verifies their results. |
| `taube-cross-family-review` | Asks another model family to review a change and recheck the fixes. |
| `taube-workflow` | Authors, validates and runs workflow files. |
| `taube-docs` | Looks up commands, flags and follow-ups offline. |

## Watch your agents in Taube Monitor

[Taube Monitor](https://github.com/lorenzh/taube-monitor) shows what your agents are doing while they work. Open it in a second terminal.

[![Taube Monitor listing a running group of four agents and finished sessions](docs/monitor.png)](https://github.com/lorenzh/taube-monitor)

Try it with sample sessions. It needs [Bun](https://bun.sh/) 1.4.2 or later and no Taube setup.

```sh
npx @losoft/taube-monitor --demo
```

Run it without `--demo` to see your own sessions.

```sh
npx @losoft/taube-monitor
```

- See which jobs run, wait in the queue or have finished, and in which worktree each agent works.
- Open a job and read its conversation live, with tool calls, model, effort and context usage.
- Compare the answers of a group side by side.
- Reply to an agent, redirect a running turn or stop a job.

See the [Taube Monitor README](https://github.com/lorenzh/taube-monitor#readme) for screenshots of each view, keys and settings.

## Supported agents

Your agent can hand work to any of these targets. Each target needs its own sign-in.

| Alias | Registry ID |
| --- | --- |
| `codex` | `codex-acp` |
| `claude` | `claude-acp` |
| `grok` | `grok-build` |
| `copilot` | `github-copilot-cli` |
| `droid` | `factory-droid` |
| `qwen` | `qwen-code` |
| `amp` | `amp-acp` |
| `mistral` | `mistral-vibe` |

You can also use any agent from the Agent Client Protocol (ACP) registry by its ID. See [registry discovery and installation](plugins/taube/skills/taube-docs/references/discovery-notes.md#registry-and-installation).

## What Taube can do

Your agent runs these features for you. Each link leads to the details.

### Delegate and run in parallel

- Use [JSON workflows](plugins/taube/skills/taube-docs/references/workflow.md) for dependent steps, bounded review loops and parallel checks. Validate the file, try it with stub replies, then run it with installed agents.
- Split an implementation into parallel jobs with `taube-orchestrating`, or ask another model family to verify changes and fixes with `taube-cross-family-review`. Both skills ship with the Codex, Claude Code and Grok plugins. [Workflow skills](plugins/taube/skills/taube-docs/references/installation.md#install-standalone-skills)
- Start several jobs in parallel and keep working. [Parallel jobs](plugins/taube/skills/taube-docs/references/parallel-jobs.md#coordinate-parallel-dispatches)
- Send the same brief to several agents as one group and compare their answers. [Groups](plugins/taube/skills/taube-docs/references/parallel-jobs.md#send-the-same-brief-to-a-group)
- Give each job its own Git worktree and branch so parallel edits stay apart. [Worktrees](plugins/taube/skills/taube-docs/references/cli.md#dispatch-in-a-git-worktree)
- Limit how many agents run at once. Extra jobs wait in a queue until a slot is free. [Session queue](plugins/taube/skills/taube-docs/references/configuration.md#limit-concurrent-sessions)
- [**Experimental**](plugins/taube/skills/taube-docs/references/remote-hosts.md#remote-hosts). Run jobs on other machines over SSH, or let Taube pick a free host.
- Send an [unpushed commit](plugins/taube/skills/taube-docs/references/cli.md#transfer-an-unpushed-commit) to a trusted SSH host and fetch the result for review. You can run an approved [setup profile](plugins/taube/skills/taube-docs/references/cli.md#worktree-setup-profiles) in each fresh worktree.
- Check [Git access](plugins/taube/skills/taube-docs/references/cli.md#check-repository-access) before a run, [retry a push](plugins/taube/skills/taube-docs/references/cli.md#repository-results) or [inspect and clean up host caches](plugins/taube/skills/taube-docs/references/cli.md#repository-inventory).

### Steer a running job

- Send another prompt to the same agent conversation by its Taube ID or by a name (alias) you choose. [Follow-ups](plugins/taube/skills/taube-docs/references/follow-ups.md#send-a-prompt-to-an-existing-conversation)
- Interrupt a running agent and give it a new instruction at once. The agent keeps its context. [Interrupt](plugins/taube/skills/taube-docs/references/follow-ups.md#interrupt-the-running-turn)
- Stop a running job. [Stop a session](plugins/taube/skills/taube-docs/references/cli.md#stop-a-session)
- Resume a finished conversation, or continue a failed or interrupted run in the agent's own session. [Resume and continue](plugins/taube/skills/taube-docs/references/resume.md)
- Compact the context of a long conversation, and prune old local session records. [Compact](plugins/taube/skills/taube-docs/references/cli.md#compact-the-context-of-a-running-session) · [Prune](plugins/taube/skills/taube-docs/references/cli.md#prune-old-local-sessions)

### Follow and collect

- Wait for jobs to finish, collect their answers and save them to files. [Waiting and collecting](plugins/taube/skills/taube-docs/references/parallel-jobs.md#wait-and-collect-results)
- List jobs as JSON or as a text table, with model, effort and context usage for each. [List sessions](plugins/taube/skills/taube-docs/references/cli.md#list-sessions) · [Model and effort](plugins/taube/skills/taube-docs/references/cli.md#choose-a-model-and-effort)
- Read a job's whole conversation, live or after it ends. [Inspect a conversation](plugins/taube/skills/taube-docs/references/cli.md#inspect-a-conversation)
- Follow jobs and read their conversations in your terminal. [Taube Monitor](plugins/taube/skills/taube-docs/references/cli.md#watch-jobs-in-taube-monitor)

### Set up and control

- Find the agents installed on your machine, their models and efforts, and their login status. [Surface discovery](plugins/taube/skills/taube-docs/references/discovery-notes.md)
- Allow tools or commands up front, or answer an agent's permission requests while it runs. [Permissions](plugins/taube/skills/taube-docs/references/permissions.md)
- Set default model, effort, permissions and output per target with `taube config`. [Dispatch defaults](plugins/taube/skills/taube-docs/references/configuration.md#configure-dispatch-defaults)
- Use `--installed-only` for jobs that must use an existing local adapter. [Dispatch options](plugins/taube/skills/taube-docs/references/cli.md#dispatch-options)
- Review a delegated permission request in Claude Code. [Permissions relay](plugins/taube/skills/taube-docs/references/permissions.md#review-a-delegated-permission-in-claude-code)
- Test a dispatch locally without a model or credentials. [Local test adapter](plugins/taube/skills/taube-docs/references/test-adapter.md)
- Show help for one command with `-h`, for example `taube sessions wait -h`. [CLI reference](plugins/taube/skills/taube-docs/references/cli.md)

## Use the CLI yourself

The plugins call the `taube` CLI for you. Use it directly in scripts or to check your setup.

List the targets Taube can see.

```sh
npx --yes @losoft/taube surfaces
```

Replace `TARGET` with an `id` from your `surfaces` output. To check whether that target is signed in, run `npx --yes @losoft/taube auth check TARGET`.

Run the dispatch from your project directory. In a plain shell, include both caller flags to identify your terminal session. Inside a coding agent that Taube detects, omit both flags to avoid `caller_conflict`.

```sh
npx --yes @losoft/taube dispatch TARGET --prompt 'Summarize this repository.' \
  --caller-harness shell --caller-session-id quick-start
```

Taube streams the reply in your terminal. See the [CLI reference](plugins/taube/skills/taube-docs/references/cli.md) for all commands, [dispatch defaults](plugins/taube/skills/taube-docs/references/configuration.md#configure-dispatch-defaults) and the [caller guide](plugins/taube/skills/taube-docs/references/cli.md#identify-the-calling-conversation).

Programs can import the versioned watch and turn types from `@losoft/taube/contract`. On reconnect, deduplicate sequenced watch events by receiving host, session ID and sequence. Skip unknown event variants and keep reading. Caller question bodies and answers are available through the scoped session commands. [Public stream contract](plugins/taube/skills/taube-docs/references/cli.md#stream-contract)

## Documentation

Read the manual online at [taube.losoft.dev](https://taube.losoft.dev), together with use cases and best practices for Taube and Taube Monitor.

| Guide | What it covers |
| --- | --- |
| [Getting started](plugins/taube/skills/taube-docs/references/getting-started.md) | From installation to a first dispatch and its result, in an agent and from the CLI |
| [Concepts](plugins/taube/skills/taube-docs/references/concepts.md) | Session, run, turn, dispatcher, caller, request ID, alias, target, adapter, surface and group |
| [Installation](plugins/taube/skills/taube-docs/references/installation.md) | npm, GitHub, native plugins, and standalone skills |
| [Authentication and permissions](plugins/taube/skills/taube-docs/references/permissions.md) | Login checks, allowances, live permission requests, and the Claude Code relay |
| [Parallel jobs and groups](plugins/taube/skills/taube-docs/references/parallel-jobs.md) | Background jobs, request IDs, groups, waiting, and results |
| [Workflows](plugins/taube/skills/taube-docs/references/workflow.md) | Validate and run JSON workflows, collect step results, and continue interrupted runs |
| [Follow-ups and interrupts](plugins/taube/skills/taube-docs/references/follow-ups.md) | Prompts to an existing conversation, queued messages, and interrupts |
| [Resume a native session](plugins/taube/skills/taube-docs/references/resume.md) | Resuming completed work and continuing failed or interrupted runs |
| [Configuration](plugins/taube/skills/taube-docs/references/configuration.md) | Dispatch defaults, `taube config`, and session limits |
| [Remote hosts](plugins/taube/skills/taube-docs/references/remote-hosts.md) | **Experimental**. SSH hosts, automatic placement, and remote results |
| [Surface discovery](plugins/taube/skills/taube-docs/references/discovery-notes.md) | Adapter discovery and installation |
| [Local test adapter](plugins/taube/skills/taube-docs/references/test-adapter.md) | Echo replies and scripted test scenarios |
| [CLI reference](plugins/taube/skills/taube-docs/references/cli.md) | Commands, flags, output, and exit status |
| [Troubleshooting](plugins/taube/skills/taube-docs/references/troubleshooting.md) | Common failures with message, cause, and remedy |

For contributors: [Development](docs/development/README.md) covers setup, testing and conventions. [Architecture](docs/development/architecture.md) describes the modules and data flows. [Releasing](docs/development/releasing.md) covers releases, merging and publishing.

## Project status

Taube is pre-1.0. Commands and behavior can change between releases.
See the [changelog](CHANGELOG.md) for what changed and [GitHub milestones](https://github.com/lorenzh/taube/milestones) for planned work.

## Contributing and community

Ask questions and report bugs in [GitHub issues](https://github.com/lorenzh/taube/issues). Small pull requests are welcome. Browse [good first issues](https://github.com/lorenzh/taube/labels/good%20first%20issue).

- Read the [contribution guide](CONTRIBUTING.md) to set up the project and open a pull request.
- Follow the [Code of Conduct](CODE_OF_CONDUCT.md).
- Report vulnerabilities through the [security policy](SECURITY.md).

## License

[MIT license](LICENSE)
