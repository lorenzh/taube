<p align="center">
  <img src="https://raw.githubusercontent.com/lorenzh/taube/main/docs/logo.svg" alt="Taube dove logo" width="128">
</p>

# Taube

[![npm](https://img.shields.io/npm/v/@losoft/taube)](https://www.npmjs.com/package/@losoft/taube)
[![CI](https://github.com/lorenzh/taube/actions/workflows/ci.yml/badge.svg)](https://github.com/lorenzh/taube/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/lorenzh/taube)](LICENSE)

Taube lets coding agents hand tasks to each other.

Ask once in Codex CLI, Claude Code, or Grok Build. Your agent can send parts of the work to other agents and bring their answers back to the same conversation. You can ask a second model family to review the work.

## How it looks

In Codex, with the Taube plugin or skills installed, type this prompt.

> Use Taube to ask Claude Code to review my changes for regressions. Give me the findings here with file names and line numbers.

Codex uses the dispatch skill to send the prompt to Claude Code. When Claude Code finishes its review, Codex collects the reply and reports the findings in your Codex conversation.

## Quick start

You need Node.js 22.13 or later and npm. Sign in to the target agent you want to use.

### Use Taube in a coding agent

For the Codex example above, install the Taube plugin from your terminal.

```sh
codex plugin marketplace add https://github.com/lorenzh/taube.git
codex plugin add taube@taube-plugins
```

Start a new Codex session and try the prompt above. The installation guide also covers the [other host plugins](plugins/taube/skills/taube-docs/references/installation.md#install-your-host-plugin) and [standalone skills](plugins/taube/skills/taube-docs/references/installation.md#install-standalone-skills).

### Try the CLI

List the targets Taube can see.

```sh
npx --yes @losoft/taube surfaces
```

Replace `TARGET` with an `id` from your `surfaces` output.
To check whether that target is signed in, run `npx --yes @losoft/taube auth check TARGET`.

Run the dispatch from your project directory. In a plain shell, include both caller flags to identify your terminal session. Inside a coding agent that Taube detects, omit both flags to avoid `caller_conflict`.

```sh
npx --yes @losoft/taube dispatch TARGET --prompt 'Summarize this repository.' \
  --caller-harness shell --caller-session-id quick-start
```

Taube streams the reply in your terminal. To skip repeated flags such as `--model` and `--effort`, save [dispatch defaults](plugins/taube/skills/taube-docs/references/cli.md#configure-dispatch-defaults) per target with `npx --yes @losoft/taube config set`. See the [caller guide](plugins/taube/skills/taube-docs/references/cli.md#identify-the-calling-conversation) for help with caller detection.

## Supported agents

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

## What you can do

- Split an implementation into parallel jobs with `taube-orchestrating`, or ask another model family to verify changes and fixes with `taube-cross-family-review`. Both skills ship with the Codex, Claude Code and Grok plugins. [Workflow skills](plugins/taube/skills/taube-docs/references/installation.md#install-standalone-skills)
- Start several jobs in parallel and keep working. [Parallel jobs](plugins/taube/skills/taube-docs/references/cli.md#coordinate-parallel-dispatches)
- Send the same brief to several agents as one group and compare their answers. [Groups](plugins/taube/skills/taube-docs/references/cli.md#send-the-same-brief-to-a-group)
- Give each job its own Git worktree and branch so parallel edits stay apart. [Worktrees](plugins/taube/skills/taube-docs/references/cli.md#dispatch-in-a-git-worktree)
- Limit how many agents run at once. Extra jobs wait in a queue until a slot is free. [Session queue](plugins/taube/skills/taube-docs/references/cli.md#limit-concurrent-sessions)
- Send another prompt to the same agent conversation by its Taube ID or by a name (alias) you choose. [Follow-ups](plugins/taube/skills/taube-docs/references/cli.md#send-a-prompt-to-an-existing-conversation)
- Interrupt a running agent and give it a new instruction at once. The agent keeps its context. [Interrupt](plugins/taube/skills/taube-docs/references/cli.md#interrupt-the-running-turn)
- Stop a running job. [Stop a session](plugins/taube/skills/taube-docs/references/cli.md#stop-a-session)
- Resume a finished conversation, or continue a failed or interrupted run in the agent's own session. [Resume and continue](plugins/taube/skills/taube-docs/references/resume.md)
- Wait for jobs to finish, collect their answers and save them to files. [Waiting and collecting](plugins/taube/skills/taube-docs/references/cli.md#wait-and-collect-results)
- List jobs as JSON or as a text table, with model, effort and context usage for each. [List sessions](plugins/taube/skills/taube-docs/references/cli.md#list-sessions) · [Model and effort](plugins/taube/skills/taube-docs/references/cli.md#choose-a-model-and-effort)
- Read a job's whole conversation, live or after it ends. [Inspect a conversation](plugins/taube/skills/taube-docs/references/cli.md#inspect-a-conversation)
- Compact the context of a long conversation, and prune old local session records. [Compact](plugins/taube/skills/taube-docs/references/cli.md#compact-the-context-of-a-running-session) · [Prune](plugins/taube/skills/taube-docs/references/cli.md#prune-old-local-sessions)
- Find the agents installed on your machine, their models and efforts, and their login status. [Surface discovery](plugins/taube/skills/taube-docs/references/discovery-notes.md)
- Allow tools or commands up front, or answer an agent's permission requests while it runs. [Permissions](plugins/taube/skills/taube-docs/references/cli.md#authentication-and-permissions)
- Set default model, effort, permissions and output per target with `taube config`. [Dispatch defaults](plugins/taube/skills/taube-docs/references/cli.md#configure-dispatch-defaults)
- Run jobs on other machines over SSH, or let Taube pick a free host. [Remote hosts](plugins/taube/skills/taube-docs/references/cli.md#remote-hosts)
- Review a delegated permission request in Claude Code. [Permissions relay](plugins/taube/skills/taube-docs/references/cli.md#review-a-delegated-permission-in-claude-code)
- Test a dispatch locally without a model or credentials. [Local test adapter](plugins/taube/skills/taube-docs/references/cli.md#test-with-a-local-acp-adapter)
- Follow jobs and read their conversations in your terminal. [Taube Monitor](plugins/taube/skills/taube-docs/references/cli.md#watch-jobs-in-taube-monitor)
- Show help for one command with `-h`, for example `taube sessions wait -h`. [CLI reference](plugins/taube/skills/taube-docs/references/cli.md)

## Documentation

| Guide | What it covers |
| --- | --- |
| [Installation](plugins/taube/skills/taube-docs/references/installation.md) | npm, GitHub, native plugins, and standalone skills |
| [CLI reference](plugins/taube/skills/taube-docs/references/cli.md) | Commands, flags, output, authentication, and permissions |
| [Session coordination](plugins/taube/skills/taube-docs/references/cli.md#coordinate-parallel-dispatches) | Background jobs, groups, dispatcher scopes, follow-ups, interrupts, and results |
| [Remote hosts](plugins/taube/skills/taube-docs/references/cli.md#remote-hosts) | SSH hosts, automatic placement, and remote results |
| [Surface discovery](plugins/taube/skills/taube-docs/references/discovery-notes.md) | Adapter discovery and installation |
| [Resume a native session](plugins/taube/skills/taube-docs/references/resume.md) | Resuming completed work and continuing failed or interrupted runs |
| [Local test adapter](plugins/taube/skills/taube-docs/references/cli.md#test-with-a-local-acp-adapter) | Echo replies and scripted test scenarios |
| [Development](docs/development.md) | Local checks, plugin integration tests, and releases |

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
