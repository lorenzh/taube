<p align="center">
  <img src="https://raw.githubusercontent.com/lorenzh/taube/main/docs/logo.svg" alt="Taube dove logo" width="128">
</p>

# Taube

[![npm](https://img.shields.io/npm/v/@losoft/taube)](https://www.npmjs.com/package/@losoft/taube)
[![CI](https://github.com/lorenzh/taube/actions/workflows/ci.yml/badge.svg)](https://github.com/lorenzh/taube/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/lorenzh/taube)](LICENSE)

**Use one harness to run the others.**

With Taube, your coding agent can ask other coding agents. You write your prompt in Codex, Claude Code or Grok Build. Your agent hands parts of the work to the others and brings their answers back into your chat. *Taube* is German for pigeon.

![You ask in Codex; Taube hands the task to Claude Code, Grok Build or another agent and brings the answers back](docs/how-it-works.png)

- **Get a second opinion.** Another model reviews what your agent wrote.
- **Split the work.** Several agents work at the same time, each in its own Git worktree.
- **Watch them.** See what every job is doing in [Taube Monitor](#watch-your-agents-in-taube-monitor).

**Website:** [taube.losoft.dev](https://taube.losoft.dev) has the manual, use cases and best practices.

**Jump to:** [Install](#install-in-your-agent) · [What to ask](#what-to-ask-your-agent) · [Taube Monitor](#watch-your-agents-in-taube-monitor) · [Supported agents](#supported-agents) · [Documentation](#documentation)

## Install in your agent

Install Taube in the agent you want to stay in. The others don't need it. You need Node.js 22.13 or later with npm, and a sign-in for every agent you want to ask.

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

Write your prompt like you always do. Mention Taube and the agent you want to ask.

> Use Taube to ask Claude Code to review my changes for regressions. Give me the findings here with file names and line numbers.

Your agent asks Claude Code, waits for the review and shows you the findings in your chat. More prompts to try:

| You want | Ask your agent |
| --- | --- |
| A second opinion | “Use Taube to let Grok review this diff. Fix what it finds, then ask it to check again.” |
| Parallel work | “Split this refactoring into three jobs and run them with Taube, each in its own worktree.” |
| To compare agents | “Send this bug to Codex, Claude and Grok as one Taube group and compare their answers.” |
| A follow-up | “Tell the Taube job `review` to also check the migration tests.” |
| A status | “Which Taube jobs are still running? Collect the finished results.” |

Every plugin comes with the same five skills. You don't have to remember them, your agent picks the one that fits your prompt.

| Skill | What your agent does with it |
| --- | --- |
| `taube-dispatch` | Starts jobs, handles permission requests and collects results from new or existing runs. |
| `taube-orchestrating` | Splits a task among parallel agents and verifies their results. |
| `taube-cross-family-review` | Asks another model family to review a change and check the fixes. |
| `taube-workflow` | Authors, validates and runs workflow files. |
| `taube-docs` | Looks up commands, flags and follow-ups offline. |

## Watch your agents in Taube Monitor

[Taube Monitor](https://github.com/lorenzh/taube-monitor) shows what your agents are doing. Open it in a second terminal.

[![Taube Monitor listing a running group of four agents and finished sessions](docs/monitor.png)](https://github.com/lorenzh/taube-monitor)

Have a look with sample sessions first. That works without any Taube setup and needs only Node.js 22.13 or later.

```sh
npx @losoft/taube-monitor --demo
```

Run it without `--demo` to see your own sessions.

```sh
npx @losoft/taube-monitor
```

- See which jobs are running, waiting or finished, and in which worktree.
- Open a job and read along, with tool calls, model, effort and context usage.
- Compare the answers of a group side by side.
- Reply to an agent, interrupt it or stop the job.

See the [Taube Monitor README](https://github.com/lorenzh/taube-monitor#readme) for screenshots of each view, keys and settings.

## Supported agents

Your agent can hand work to all of these. You need to be signed in to the ones you use.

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

Ask your agent for any of this, it knows the commands. The links lead to the details.

### Delegate and run in parallel

- [Find named workflows and inspect their settings](plugins/taube/skills/taube-docs/references/workflow.md#discover-definitions). Validate dependent steps, review loops and parallel checks with [stub replies](plugins/taube/skills/taube-docs/references/workflow.md#validate-and-run) before running them with installed agents.
- [Supervise a detached workflow](plugins/taube/skills/taube-docs/references/workflow.md#supervise-detached-workflows). Watch step progress, answer requests and [acknowledge a final decision](plugins/taube/skills/taube-docs/references/cli.md#collect-a-workflow-decision). Bind a stop to the [run epoch you observed](plugins/taube/skills/taube-docs/references/cli.md#watch-workflow-runs).
- Split an implementation into parallel jobs with `taube-orchestrating`, or ask another model family to verify changes and fixes with `taube-cross-family-review`. Both skills ship with the Codex, Claude Code and Grok plugins. [Workflow skills](plugins/taube/skills/taube-docs/references/installation.md#install-standalone-skills)
- Start [parallel jobs](plugins/taube/skills/taube-docs/references/parallel-jobs.md#coordinate-parallel-dispatches). If a detached receipt gets lost, [retry the identical request](plugins/taube/skills/taube-docs/references/parallel-jobs.md#recover-a-lost-receipt) with the same request ID.
- Send the same brief to several agents as one group and compare their answers. [Groups](plugins/taube/skills/taube-docs/references/parallel-jobs.md#send-the-same-brief-to-a-group)
- Give each job [its own worktree and base commit](plugins/taube/skills/taube-docs/references/cli.md#dispatch-in-a-git-worktree). Run an approved [setup profile](plugins/taube/skills/taube-docs/references/cli.md#worktree-setup-profiles) once per fresh worktree, locally or on a named host.
- Limit how many agents run at once. Extra jobs wait in a queue until a slot is free. [Session queue](plugins/taube/skills/taube-docs/references/configuration.md#limit-concurrent-sessions)

### Run on other machines

- [**Experimental**](plugins/taube/skills/taube-docs/references/remote-hosts.md#remote-hosts). [Inspect SSH hosts](plugins/taube/skills/taube-docs/references/remote-hosts.md#inspect-hosts-and-adapters), [connect and install Taube](plugins/taube/skills/taube-docs/references/remote-hosts.md#connect-and-check-a-host), and refresh adapter logins.
- [Install a public key](plugins/taube/skills/taube-docs/references/remote-hosts.md#ssh-key-login) or [keep a key in your SSH agent](plugins/taube/skills/taube-docs/references/remote-hosts.md#ssh-agent-status). [Choose a host](plugins/taube/skills/taube-docs/references/remote-hosts.md#choose-a-host) by name or let Taube select one with matching labels and capacity.
- [Send an unpushed commit](plugins/taube/skills/taube-docs/references/remote-hosts.md#send-an-unpushed-commit) and fetch the result for review. With publication approval, [check Git access and deliver a branch](plugins/taube/skills/taube-docs/references/remote-hosts.md#deliver-a-branch) from the receiver. [Inspect and clean up repository caches](plugins/taube/skills/taube-docs/references/remote-hosts.md#clean-up-receiver-storage).

### Steer a running job

- Send another prompt to the same agent conversation by its Taube ID or by a name (alias) you choose. [Follow-ups](plugins/taube/skills/taube-docs/references/follow-ups.md#send-a-prompt-to-an-existing-conversation)
- Interrupt a running agent and give it a new instruction at once. The agent keeps its context. [Interrupt](plugins/taube/skills/taube-docs/references/follow-ups.md#interrupt-the-running-turn)
- Stop a running job. [Stop a session](plugins/taube/skills/taube-docs/references/cli.md#stop-a-session)
- Resume a finished conversation, or continue a failed or interrupted run in the agent's own session. [Resume and continue](plugins/taube/skills/taube-docs/references/resume.md)
- [Answer caller questions](plugins/taube/skills/taube-docs/references/permissions.md#answer-a-caller-question), exchange attachments, set deadlines and track progress. Agents with the `brief` tool can reread their instructions after [context compaction](plugins/taube/skills/taube-docs/references/cli.md#compact-the-context-of-a-running-session).
- [Preview and prune sessions and workflow journals](plugins/taube/skills/taube-docs/references/cli.md#prune-sessions-and-workflows) locally or on a named host. Review [retained worktrees and branches](plugins/taube/skills/taube-docs/references/cli.md#remove-a-dispatch-worktree) before removal.

### Follow and collect

- Wait for jobs to finish, collect their answers and save them to files. [Waiting and collecting](plugins/taube/skills/taube-docs/references/parallel-jobs.md#wait-and-collect-results)
- [List or watch jobs](plugins/taube/skills/taube-docs/references/cli.md#watch-sessions) for model, effort, context usage, last activity and optional cumulative cost. [Read one caller’s sessions](plugins/taube/skills/taube-docs/references/cli.md#read-sessions-by-caller) across dispatchers.
- [Follow a remote session](plugins/taube/skills/taube-docs/references/remote-hosts.md#follow-a-remote-session) on the receipt’s host. When recorded, `origin.hostname` identifies the sender. Continuous watch reports setup status and branch delivery changes.
- Read a job’s [whole conversation](plugins/taube/skills/taube-docs/references/cli.md#inspect-a-conversation) or [stream incremental updates](plugins/taube/skills/taube-docs/references/cli.md#stream-conversation-deltas).
- Follow jobs and read their conversations in your terminal. [Taube Monitor](plugins/taube/skills/taube-docs/references/cli.md#watch-jobs-in-taube-monitor)

### Set up and control

- Find the agents installed on your machine, their models and efforts, and their login status. [Surface discovery](plugins/taube/skills/taube-docs/references/discovery-notes.md)
- [Register a launcher or pin a version](plugins/taube/skills/taube-docs/references/discovery-notes.md#registry-and-installation) and [check for adapter updates](plugins/taube/skills/taube-docs/references/discovery-notes.md#update-an-installed-adapter).
- [Connect external MCP servers](plugins/taube/skills/taube-docs/references/configuration.md#connect-external-mcp-servers) to local conversations over HTTP, SSE or stdio.
- Choose the adapter’s [session mode](plugins/taube/skills/taube-docs/references/permissions.md#session-mode-and-permission-mode) with `--session-mode` (the `--mode` alias is deprecated). Set who answers permission requests separately with `--permission-mode`.
- Allow tools or commands up front, or answer an agent's permission requests while it runs. [Permissions](plugins/taube/skills/taube-docs/references/permissions.md)
- Set default model, effort, permissions and output per target with `taube config`. [Dispatch defaults](plugins/taube/skills/taube-docs/references/configuration.md#configure-dispatch-defaults)
- Use `--installed-only` for jobs that must use an existing local adapter. [Dispatch options](plugins/taube/skills/taube-docs/references/cli.md#dispatch-options)
- Review a delegated permission request in Claude Code. [Permissions relay](plugins/taube/skills/taube-docs/references/permissions.md#review-a-delegated-permission-in-claude-code)
- Test a dispatch locally without a model or credentials. [Local test adapter](plugins/taube/skills/taube-docs/references/test-adapter.md)
- Look up commands with `taube --help` or narrow the output with `taube sessions wait -h`. [CLI help and options](plugins/taube/skills/taube-docs/references/cli.md#help-and-option-syntax)

## Use the CLI yourself

Your agent calls the `taube` command for you. You can call it yourself in a script, or to check your setup. Start with the list of agents Taube finds on your machine. The CLI calls them targets.

```sh
npx --yes @losoft/taube surfaces --host local
```

Pick an `id` from that output and use it in place of `TARGET`. To see whether that agent is signed in, run `npx --yes @losoft/taube auth check TARGET`.

Send a prompt from your project directory. In a plain shell, Taube needs both caller flags to know who is asking. Leave both out inside a coding agent that Taube detects, otherwise the command can fail with `caller_conflict`.

```sh
npx --yes @losoft/taube dispatch TARGET --prompt 'Summarize this repository.' \
  --caller-harness shell --caller-session-id quick-start
```

The reply appears in your terminal while it is written. Plain-shell [workflow runs](plugins/taube/skills/taube-docs/references/workflow.md#validate-and-run) need the same caller flags, even with `--stub`. See the [CLI reference](plugins/taube/skills/taube-docs/references/cli.md) for all commands, [dispatch defaults](plugins/taube/skills/taube-docs/references/configuration.md#configure-dispatch-defaults) and the [caller guide](plugins/taube/skills/taube-docs/references/cli.md#identify-the-calling-conversation).

Programs can import the versioned watch and turn types from `@losoft/taube/contract`. On reconnect, deduplicate sequenced watch events by receiving host, session ID and sequence. Skip unknown event variants and keep reading. Caller question bodies and answers are available through the scoped session commands. [Public stream contract](plugins/taube/skills/taube-docs/references/cli.md#stream-contract)

## Documentation

Read the manual online at [taube.losoft.dev](https://taube.losoft.dev), together with use cases and best practices for Taube and Taube Monitor.

| Guide | What it covers |
| --- | --- |
| [Getting started](plugins/taube/skills/taube-docs/references/getting-started.md) | From installation to a first dispatch and its result, in an agent and from the CLI |
| [Concepts](plugins/taube/skills/taube-docs/references/concepts.md) | Sessions, turns, caller queries across dispatchers, request IDs, aliases, targets and groups |
| [Installation](plugins/taube/skills/taube-docs/references/installation.md) | npm, GitHub, native plugins, and standalone skills |
| [Authentication and permissions](plugins/taube/skills/taube-docs/references/permissions.md) | Login checks, session modes, caller questions, attachments, permissions and the Claude Code relay |
| [Parallel jobs and groups](plugins/taube/skills/taube-docs/references/parallel-jobs.md) | Background jobs, receipt recovery, worktrees, activity, cost and results |
| [Workflows](plugins/taube/skills/taube-docs/references/workflow.md) | Named definitions, validation, detached supervision, decisions and continuation |
| [Follow-ups and interrupts](plugins/taube/skills/taube-docs/references/follow-ups.md) | Prompts to an existing conversation, queued messages, and interrupts |
| [Resume a native session](plugins/taube/skills/taube-docs/references/resume.md) | Resuming completed work and continuing failed or interrupted runs |
| [Configuration](plugins/taube/skills/taube-docs/references/configuration.md) | Dispatch defaults, external MCP servers and session limits |
| [Remote hosts](plugins/taube/skills/taube-docs/references/remote-hosts.md) | **Experimental**. [SSH and host checks](plugins/taube/skills/taube-docs/references/remote-hosts.md#connect-and-check-a-host), [placement](plugins/taube/skills/taube-docs/references/remote-hosts.md#choose-a-host), [Git transfers and setup](plugins/taube/skills/taube-docs/references/remote-hosts.md#choose-a-checkout), [receipt recovery](plugins/taube/skills/taube-docs/references/remote-hosts.md#recover-a-lost-receipt) and [cleanup](plugins/taube/skills/taube-docs/references/remote-hosts.md#clean-up-receiver-storage) |
| [Surface discovery](plugins/taube/skills/taube-docs/references/discovery-notes.md) | Adapter discovery, registry pins, installation and updates |
| [Local test adapter](plugins/taube/skills/taube-docs/references/test-adapter.md) | Echo replies and scripted test scenarios |
| [CLI reference](plugins/taube/skills/taube-docs/references/cli.md) | Commands, flags, output, and exit status |
| [Troubleshooting](plugins/taube/skills/taube-docs/references/troubleshooting.md) | Common failures with message, cause, and remedy |

For contributors: [Development](docs/development/README.md) covers setup, testing and conventions. [Architecture](docs/development/architecture.md) describes the modules and data flows. [Releasing](docs/development/releasing.md) covers releases, merging and publishing.

## Project status

Taube is below version 1.0, so commands and behavior can change between releases.
See the [changelog](CHANGELOG.md) for what changed and [GitHub milestones](https://github.com/lorenzh/taube/milestones) for planned work.

## Contributing and community

Ask questions and report bugs in [GitHub issues](https://github.com/lorenzh/taube/issues). Small pull requests are welcome. Browse [good first issues](https://github.com/lorenzh/taube/labels/good%20first%20issue).

- Read the [contribution guide](CONTRIBUTING.md) to set up the project and open a pull request.
- Follow the [Code of Conduct](CODE_OF_CONDUCT.md).
- Report vulnerabilities through the [security policy](SECURITY.md).

## License

[MIT license](LICENSE)
