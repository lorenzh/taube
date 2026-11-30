# Taube

Taube lets Codex CLI, Claude Code, Cursor, and Grok Build hand tasks to each other from the terminal. You stay in the original conversation and get the other agent’s answer there.

> Ask Codex to review my current diff. Report any bugs with file names and line numbers.

Each host plugin adds the `taube-dispatch` skill. It calls the same local CLI in all four hosts. Taube starts a fresh target session through the Agent Client Protocol (ACP), without an MCP server. [acpx documentation](https://acpx.sh/)

```text
Claude Code → taube → acpx → Codex
```

You can also use the Taube command directly from a shell or script.

## Install Taube

You need Node.js 22.13 or later and npm. Install the CLI for the host where you start tasks. Sign in to each target agent you plan to use.

Install Taube globally from [npm](https://www.npmjs.com/package/@losoft/taube).

```sh
npm install -g @losoft/taube
taube surfaces
```

The `taube surfaces` command lists supported targets and their effort options in JSON. The `launcher.onPath` field shows whether Taube found the ACP launcher for that target on `PATH`. Taube reports the sign-in status as `unverified`. On the first dispatch to a target, `acpx` can install its adapter through npm.

### Install from GitHub

To install from GitHub, you also need Git and Bun 1.4.2 or later. Keep `bun` on your `PATH` during installation. If you use npm 12, add `--allow-git=root` to the install command.

```sh
npm install --prefix "$HOME/.local/share/taube" github:lorenzh/taube
export PATH="$HOME/.local/share/taube/node_modules/.bin:$PATH"
taube surfaces
```

Add the `export PATH` line to your shell startup file to use Taube in future sessions.

### Install your host plugin

Choose the host you use to start the task. Start the host from a shell with `taube` on its `PATH`.

#### Codex

```sh
codex plugin marketplace add https://github.com/lorenzh/taube.git
codex plugin add taube@taube-plugins
```

Start a new Codex session. Type `$` and select `taube-dispatch`.

#### Claude Code

```sh
claude plugin marketplace add https://github.com/lorenzh/taube.git
claude plugin install taube@taube-plugins
```

Start a new Claude Code session and run `/taube:taube-dispatch`.

#### Cursor

Add the GitHub marketplace from a terminal signed in to Cursor:

```sh
cursor-agent plugin marketplace add https://github.com/lorenzh/taube.git
```

Start `cursor-agent`, open `/plugins`, and install **Taube** from **taube-plugins**. In a fresh session, ask Cursor to use `taube-dispatch` to list the available targets. If you use the `agent` command, check `agent --version` first. Both Cursor and Grok can provide that name.

For a single CLI session, Cursor can also load the plugin included with a global npm installation.

```sh
cursor-agent --plugin-dir "$(npm root -g)/@losoft/taube/plugins/taube"
```

If you installed from GitHub with the prefix above, use this path.

```sh
cursor-agent --plugin-dir "$HOME/.local/share/taube/node_modules/@losoft/taube/plugins/taube"
```

#### Grok Build

```sh
grok plugin install 'lorenzh/taube#plugins/taube' --trust
```

`--trust` confirms that you trust the plugin from this repository. Start a new Grok Build session and run `/taube-dispatch`.

## Dispatch a task

Ask Taube in your host to delegate a task to `codex`, `claude`, `cursor`, or `grok`. Include the working directory, the scope, and the result you want. An orchestration workflow can call `taube surfaces` to list targets before handing off a brief through `taube-dispatch`.

From a shell or script, send the brief on standard input.

```sh
taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

The working directory defaults to the current directory. Use `--model ID` and `--effort LEVEL` to set individual options. If you omit either option, Taube uses the target's default for that option. Use model IDs and effort values supported by the target adapter. To dispatch to Cursor, put `cursor-agent` on your `PATH` and sign in with `cursor-agent login`. Choose a model variant offered by Cursor with `--model`. The Cursor adapter in this setup does not expose a separate `--effort` setting.

Taube streams the agent's answer to stdout and writes diagnostics to stderr. If the process fails or the turn is incomplete, Taube exits with a nonzero status. Some adapters return provider errors as answer text and mark the turn complete.

### Authentication and permissions

The target uses its own login and permission settings. Taube does not inherit the calling host's Auto mode. Taube runs without interactive permission prompts. The calling host must allow the child process to reach its provider and access its session files.

Run Taube in workspaces you trust. The `acpx` CLI reads local project configuration. That configuration can set a custom launcher.

### Try the direct ACP client

The default backend is `acpx`. To test Taube's own client on one dispatch, set `TAUBE_ACP_BACKEND=direct` for that command.

```sh
printf '%s\n' 'Summarize this project.' | TAUBE_ACP_BACKEND=direct taube dispatch claude --cwd "$PWD"
```

The direct client starts `codex-acp`, `claude-agent-acp`, `cursor-agent acp`, or `grok agent stdio`. For Codex and Claude it can use a pinned npm adapter when the launcher is missing from `PATH`. Each dispatch opens a fresh session using the target's local login.

The direct client declines permission prompts and reports them as dispatch failures. It does not offer client-side file or terminal operations. The target may still use its own built-in tools under its own permissions. The preview supports an explicit launcher argument array in `agents[profile].argv` in the working directory's `.acpxrc.json`. Use the default backend for other acpx configuration or permission policies.

## Development

Run the checks from a local copy of the repository.

```sh
bun install --frozen-lockfile
bun run check
bun test
```

To run installation checks for Codex, Claude Code, and Grok Build, put `codex`, `claude`, and `grok` on your `PATH`. The tests use isolated configuration directories and do not send model prompts.

```sh
TAUBE_TEST_NATIVE_PLUGINS=1 bun test test/plugins.test.ts
```

Contributions go through pull requests. CI checks the build, types, formatting, tests, and synchronized patch versions.

When a merge changes the npm package, CI publishes a new npm version. For this check, CI ignores the root README, version numbers, and development metadata. [Contributor instructions](AGENTS.md)

## License

[MIT](LICENSE)
