# Taube

Taube lets Codex, Claude Code, and Grok Build delegate tasks to one another.
Each host loads a native plugin with the same dispatch skill. The `taube` command runs the target agent through `acpx`.

## Requirements

- Bun 1.4.2 or later, Node.js 22.13 or later, and npm
- The host CLI where you want to load the plugin
- Authentication for each target agent you want to dispatch. `acpx` uses the target's ACP adapter and may bootstrap it through npm on first use.

## Set up the Taube command

From the Taube checkout, install the dependencies and link the command into your Bun bin directory. Make sure `bun` and the directory printed by `bun pm bin -g` are on your `PATH`.

```sh
bun install --frozen-lockfile
bun link
taube surfaces
```

`taube surfaces` returns JSON with the supported targets, their effort option, and whether the ACP launcher is on `PATH`. The command is local. Account access and concrete model IDs and effort values depend on the target and are verified separately.

## Install a host plugin

Run the installation commands from the Taube checkout. Start a new host session after installing.

### Codex

```sh
codex plugin marketplace add "$PWD"
codex plugin add taube@taube-plugins
codex plugin list --marketplace taube-plugins
```

Type `$` in Codex and select `taube-dispatch` from the Taube plugin.

### Claude Code

```sh
claude plugin marketplace add "$PWD"
claude plugin install taube@taube-plugins
claude plugin details taube@taube-plugins
```

Run `/taube:taube-dispatch` in Claude Code. To try the plugin for one session, run `claude --plugin-dir "$PWD/plugins/taube"`.

### Grok Build

```sh
grok plugin install "$PWD/plugins/taube" --trust
grok plugin details taube
```

`--trust` confirms the local plugin install. Run `/taube-dispatch` in Grok Build or look for `taube-dispatch` in `grok inspect`.

## Dispatch a task

In the host, ask Taube to delegate a scoped task to a target. An agent orchestration workflow can also use `taube-dispatch` to discover the dispatch surface and pass it an authorized brief.

From a shell, send the brief on standard input. The working directory defaults to the current directory. Pass `--model ID` and `--effort LEVEL` when you need explicit target settings. Omitted settings use the target adapter's defaults.

```sh
taube dispatch codex --cwd "$PWD" <<'BRIEF'
Read README.md and summarize the setup steps in three bullets. Leave the files untouched.
BRIEF
```

Each dispatch starts a fresh target session. The target uses its own permission settings and login. Taube does not inherit the caller's Auto mode. Model and effort can be selected independently. The source host must let the child process reach its provider and access its session files. A sandboxed host may require approval for the specific dispatch.

Run Taube in workspaces you trust. acpx honors local project configuration, including custom agent launchers. Taube streams the target's answer to stdout and reports process failures and incomplete ACP turns with a nonzero exit code. If an adapter sends a provider error as ordinary assistant text and marks the turn complete, that text reaches the caller as an answer.

## Run the tests

```sh
bun run check
bun test
```

To check discovery through all three native loaders, put `codex`, `claude`, and `grok` on `PATH` and run the plugin tests with isolated configuration directories. These tests do not require an account or send model prompts.

```sh
TAUBE_TEST_NATIVE_PLUGINS=1 bun test test/plugins.test.ts
```

## License

[MIT](LICENSE)
