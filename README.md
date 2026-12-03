# Taube

[![npm](https://img.shields.io/npm/v/@losoft/taube)](https://www.npmjs.com/package/@losoft/taube)
[![CI](https://github.com/lorenzh/taube/actions/workflows/ci.yml/badge.svg)](https://github.com/lorenzh/taube/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/lorenzh/taube)](LICENSE)

Taube lets Codex CLI, Claude Code, and Grok Build hand tasks to each other from the terminal. You stay in the original conversation and get the other agent's answer there.

Taube connects directly to target adapters through the Agent Client Protocol (ACP). Each task starts a fresh session. Codex, Claude Code, and Grok Build share three skills. You can also install them individually with `npx skills add lorenzh/taube --skill NAME`.

| Skill | When to use it |
| --- | --- |
| `taube-dispatch` | Discover targets and send a task to an agent. |
| `taube-collect` | Get finished results from this dispatcher or wait for the next job to finish. |
| `taube-docs` | Look up commands, flags, and follow-ups offline. |

## Try it

You need Node.js 22.13 or later and npm. Sign in to each target agent you plan to use. In scripts, `npx --yes` skips the npm install prompt.

```sh
npx --yes @losoft/taube surfaces
npx --yes @losoft/taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

`surfaces` lists the available targets. A foreground dispatch streams the assistant’s answer to standard output. If Taube cannot detect your caller, see [how to supply a caller identity](plugins/taube/skills/taube-docs/references/cli.md#identify-the-calling-conversation).

## Add an ACP target

Run `taube surfaces` to discover local adapters, including registry launchers already on PATH. Listing inspects files without starting candidates. For example, an installed OpenCode can be probed directly with `taube surfaces opencode --models`.

Run `taube surfaces --registry` to browse the full stable ACP Registry. Run `taube adapters add opencode` to save its current entry and launcher arguments. The saved entry remains available offline. If you also need the executable, run `taube install opencode binary`. For an npm distribution, use a command such as `taube install pi-acp npx`. For `dispatch codex` and `dispatch claude`, Taube can run the deployed pinned adapter through npx when there is no local launcher or registration.

To override a registry launcher or add an unlisted adapter, save a literal argument array like this in `config.json` in the directory printed by `taube --print-home` (normally `~/.taube`).

```json
{"agents":{"opencode":{"argv":["opencode","acp"]}}}
```

Run `taube surfaces opencode --models` to see what the installed adapter advertises. From your caller conversation, run `taube dispatch opencode --prompt "Summarize this project."`. Use the same configuration shape for any installed ACP stdio adapter, including `["pi-acp"]` for the Pi ACP bridge.

## Coordinate agents

Use the same dispatcher ID for jobs that belong together. Run these commands from a conversation Taube can detect. With the CLI installed, start two sessions and wait for their results:

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt 'Summarize the changes.'
taube dispatch claude --detach --request-id review --prompt 'Review the changes for regressions.'
taube sessions wait --request-id implementation --request-id review --include-result
```

Open [Taube Monitor](https://github.com/lorenzh/taube-monitor) to follow sessions and inspect their conversations in a terminal.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Installation](plugins/taube/skills/taube-docs/references/installation.md) | npm, GitHub, native host plugins and standalone skills |
| [CLI reference](plugins/taube/skills/taube-docs/references/cli.md) | Commands and flags, streams and structured output, authentication, permissions, and exit codes |
| [Session coordination](plugins/taube/skills/taube-docs/references/cli.md#coordinate-parallel-dispatches) | Detached jobs, dispatcher scopes, follow-ups, and waiting for results |
| [Development](docs/development.md) | Local checks, plugin integration tests, and releases |

[MIT license](LICENSE)
