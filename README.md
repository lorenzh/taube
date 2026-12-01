# Taube

Taube lets Codex CLI, Claude Code, Cursor, and Grok Build hand tasks to each other from the terminal. You stay in the original conversation and get the other agent’s answer there.

> Ask Codex to review my current diff. Report any bugs with file names and line numbers.

Taube connects directly to target adapters through the Agent Client Protocol (ACP). Each task starts a fresh session. The `taube-dispatch` skill calls the same CLI from each host.

## Run Taube

You need Node.js 22.13 or later and npm. Sign in to each target agent you plan to use.

Run Taube from a shell or script without a global install.

```sh
npx @losoft/taube surfaces
```

In scripts, use `npx --yes @losoft/taube` to skip the npm install prompt. See the [CLI reference](#cli-reference) for dispatch examples and options.

### Install the skill on its own

```sh
npx skills add lorenzh/taube --skill taube-dispatch
```

Choose the host where you want to use the skill. For a project install in Codex without prompts, run the following command.

```sh
npx --yes skills add lorenzh/taube --skill taube-dispatch --agent codex --yes
```

### Install the CLI globally

```sh
npm install -g @losoft/taube
taube surfaces
```

### Install the CLI from GitHub

You also need Git and Bun 1.4.2 or later. Keep `bun` on your `PATH` during installation. If you use npm 12, add `--allow-git=root` to the install command.

```sh
npm install --prefix "$HOME/.local/share/taube" github:lorenzh/taube
export PATH="$HOME/.local/share/taube/node_modules/.bin:$PATH"
taube surfaces
```

Add the `export PATH` line to your shell startup file to use Taube in future sessions.

### Install your host plugin

Choose the host where you want to use `taube-dispatch`.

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

Add the GitHub marketplace from a terminal signed in to Cursor.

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

## CLI reference

| Command | What it does |
| --- | --- |
| `npx @losoft/taube surfaces` | Lists targets and their built-in ACP launchers as JSON. |
| `npx @losoft/taube dispatch <target> [--cwd DIR] [--model ID] [--effort LEVEL]` | Reads one instruction from stdin and sends it to a fresh target session. |
| `npx @losoft/taube --help` | Shows usage. You can also use `-h`, `dispatch --help`, or `dispatch <target> --help`. |

If `taube` is on `PATH`, you can use it in place of `npx @losoft/taube`.

```sh
npx --yes @losoft/taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

### Dispatch options

| Option | Default | What it sets |
| --- | --- | --- |
| `--cwd DIR` | Current directory | Working directory for the adapter and the new session. Relative paths start from the current directory. |
| `--model ID` | Target session default | A model ID advertised by the target adapter. |
| `--effort LEVEL` | Target session default | An effort value advertised by the target adapter. For Cursor, use a model variant with `--model`. |

### Targets and launchers

| Target ID | Agent | ACP launcher | Launcher profile | Effort option |
| --- | --- | --- | --- | --- |
| `codex` | Codex | `codex-acp` | `codex` | `reasoning_effort` |
| `claude` | Claude Code | `claude-agent-acp` | `claude` | `effort` |
| `cursor` | Cursor | `cursor-agent acp` | `cursor` | None |
| `grok` | Grok Build | `grok agent stdio` | `grok-build` | `reasoning_effort` |

If the Codex or Claude launcher is unavailable, Taube runs a pinned npm adapter through `npx`. Cursor needs `cursor-agent` on `PATH`. Grok Build needs `grok` on `PATH`. An explicit local launcher takes precedence over both.

Each `surfaces` entry has `id`, `profile`, `effortOption`, `launcher.command`, `launcher.onPath`, and `account`. The `launcher.onPath` field checks the built-in launcher on `PATH`. The `account` field is always `unverified`. The field `effortOption` names the adapter setting or is `null` for Cursor. Taube checks model IDs and effort values against the options the adapter advertises for the session.

### Authentication and permissions

Taube uses the local login for each target. If Taube reports an authentication error, sign in through the target CLI. For Cursor, run `cursor-agent login`.

For Codex, `CODEX_PATH` selects the `codex` executable. If `CODEX_PATH` is unset, Taube looks for `codex` on `PATH`.

Taube declines interactive permission requests and fails the dispatch. The target controls permissions for its built-in tools. The calling host's Auto mode does not apply to the target. The calling host still controls access to the provider and local session files. Taube supplies no ACP file or terminal operations.

### Local launcher override

Taube reads `.acpxrc.json` directly in the working directory set by `--cwd`. It uses `agents[profile].argv` to set the launcher for the selected target. The first array item is the executable. The remaining items are arguments. Taube starts the executable directly, with no shell expansion.

```json
{
  "agents": {
    "grok-build": {
      "argv": ["/path/to/grok", "agent", "stdio"]
    }
  }
}
```

Taube accepts only the `argv` key in the selected launcher profile. Taube uses this file only for local launcher configuration. Global acpx configuration and acpx permission policies have no effect. On Windows, use a native executable or an interpreter as the override command. Run Taube in a directory you trust because its local configuration can run an executable.

### Output and exit status

Taube streams the answer from the target to stdout and sends diagnostics to stderr. A failed dispatch can leave partial answer text on stdout. Some adapters put provider errors in the answer and report a complete turn.

| Status | Meaning |
| --- | --- |
| `0` | The command succeeded. For `dispatch`, the adapter reported `end_turn`. |
| `1` | Taube rejected the request or the adapter stopped early, for example at the token limit. |
| `130` | The adapter cancelled the turn or the process received `SIGINT`. |
| Other nonzero status | An adapter exited with an error or the process received another signal. Taube reports signal exits as `128` plus the signal number. |

If Taube reports an empty instruction, send a non-empty brief on stdin. If the adapter rejects a model or effort value, select a value it advertises. If a launcher fails to start, check `PATH` and the local launcher override. For a missing Codex or Claude adapter, also check that `npx` is available.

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
