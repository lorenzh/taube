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
| `npx @losoft/taube surfaces` | Lists targets, launchers, and the last authentication check as JSON. |
| `npx @losoft/taube dispatch <target> [--cwd DIR] [--model ID] [--effort LEVEL] [--dispatcher ID]` | Reads one instruction from stdin and sends it to a fresh target session. |
| `npx @losoft/taube sessions [options]` | Lists the current dispatcher’s sessions as JSON, newest first. |
| `npx @losoft/taube auth check <target>` | Checks the target CLI’s login status and saves the result. |
| `npx @losoft/taube --version` | Prints the package version. Short form: `-V`. |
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
| `--dispatcher ID` | Calling session identity, when available | Associate this dispatch with a caller so it can find its own work later. |

### List sessions

By default, `taube sessions` lists the work started by the calling conversation, across working directories. `--mine` makes that default explicit. Use `--dispatcher ID` to look up another dispatcher, or `--all` for all dispatches in the same Taube home. Each view accepts a status filter.

```sh
npx @losoft/taube sessions --status running
npx @losoft/taube sessions --dispatcher review-42 --status finished
npx @losoft/taube sessions --all
```

A session is `running` until the dispatch ends. The `finished` filter matches `completed`, `failed`, and `interrupted`. You can filter by each of those outcomes separately. Each record includes a Taube `id`, the target and dispatcher, working directory, timestamps, exit code, and the adapter's `acpSessionId` once available. After a hard process kill, the exit code and finish time can be unknown.

For a shell or host without a conversation ID, choose a dispatcher ID once and reuse it across calls. For example:

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
printf '%s\n' 'Summarize the project.' | npx @losoft/taube dispatch grok
npx @losoft/taube sessions
```

Taube records the dispatcher when the dispatch starts. It uses, in order, an explicit `--dispatcher ID`, `TAUBE_DISPATCHER`, or a single host conversation ID from `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`. A dispatched agent receives its own Taube session ID as `TAUBE_DISPATCHER`. Its default list therefore shows its direct children. A process ID helps Taube detect interrupted work. It cannot reliably identify a conversation across shells or restarts.

If the caller has no identifiable conversation, a dispatch records a null dispatcher. It remains visible with `--all`. In that situation, the default list asks for a dispatcher ID or `--all`.

Taube stores session metadata and authentication results under `~/.taube`. Set `LOSOFT_TABE_HOME` to use another directory. Session records contain metadata only. Dispatcher filters share the file permissions of the local OS account.

### Targets and launchers

| Target ID | Agent | ACP launcher | Launcher profile | Effort option |
| --- | --- | --- | --- | --- |
| `codex` | Codex | `codex-acp` | `codex` | `reasoning_effort` |
| `claude` | Claude Code | `claude-agent-acp` | `claude` | `effort` |
| `cursor` | Cursor | `cursor-agent acp` | `cursor` | None |
| `grok` | Grok Build | `grok agent stdio` | `grok-build` | `reasoning_effort` |

If the Codex or Claude launcher is unavailable, Taube runs a pinned npm adapter through `npx`. Cursor needs `cursor-agent` on `PATH`. Grok Build needs `grok` on `PATH`. An explicit local launcher takes precedence over both.

Each `surfaces` entry includes the target ID, launcher profile, and built-in launcher command. `launcher.onPath` reports whether that executable is on `PATH`. `effortOption` names the adapter setting or is `null` for Cursor. Taube checks model IDs and effort values against the options the adapter advertises for the session.

### Authentication and permissions

`taube surfaces` reads the last known `authenticated` value and its UTC timestamp, `checkedAt`. A new target starts with `authenticated: false` and `checkedAt: null`, meaning it still needs a check. To refresh one target explicitly, run:

```sh
npx @losoft/taube auth check codex
```

The check queries the local target CLI and prints `target`, `authenticated`, and `checkedAt` as JSON. It exits with 0 for a confirmed login and 1 for a confirmed logout. An inconclusive check, such as a missing executable or unavailable service, exits with 1 and reports the reason on stderr. Some Grok Build versions cannot confirm login through their usage command. A successful Grok dispatch then supplies the first confirmation. The previous result remains available in `surfaces`.

A successful dispatch also records `authenticated: true` and refreshes the timestamp. If the adapter explicitly requests authentication, Taube records `false`. Other dispatch failures preserve the previous result. To sign in, use the target CLI. For Cursor, run `cursor-agent login`.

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
