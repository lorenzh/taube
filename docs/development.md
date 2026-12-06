# Development

Run the checks from a local copy of the repository.

```sh
bun install --frozen-lockfile
bun run check
bun test
```

Tests that spawn the CLI run with a default timeout of 30 seconds. On a slow host, set `TAUBE_TEST_TIMEOUT_SCALE` to multiply this default and the scaled timers in the registry and session wait tests. Where the sandbox denies listening on `127.0.0.1`, the registry tests that need a loopback server are skipped and the reason is printed.

```sh
TAUBE_TEST_TIMEOUT_SCALE=4 bun test
```

To test home resolution in a dev build, run `taube --print-home` with that build on PATH. Use the exit status to check support independently of the package version.

To run installation checks for Codex, Claude Code, and Grok Build, put `codex`, `claude`, and `grok` on your `PATH`. The tests use isolated configuration directories and do not send model prompts.

```sh
TAUBE_TEST_NATIVE_PLUGINS=1 bun test test/plugins.test.ts
```

To exercise the Claude Code permission pane against the synthetic ACP adapter, install Claude Code and tmux and run the terminal test on Linux. It uses a temporary host configuration, a private tmux socket, and a loopback model URL. The fixture emits structured ACP requests for a synthetic push and PR creation. The tests compare the option IDs received by the worker under manual and Auto policies. The same push rule grants once in the calling directory and refuses in a linked worktree of the same fixture repository. Neither command executes.

```sh
TAUBE_TEST_CLAUDE_TUI=1 bun test test/detach.test.ts -t 'Claude terminal forwards'
```

Edit the CLI, installation, discovery, and session follow-up guides in `plugins/taube/skills/taube-docs/references/`. The standalone installer copies that directory with the skill. The corresponding files under `docs/` link to the same guides.

Contributions go through pull requests. CI checks the build, types, formatting, tests, and synchronized patch versions.

Use a Conventional Commits title such as `fix(cli): handle empty input`. The scope is optional. Add `!` before the colon for a breaking change. Squash-merge each pull request with its title as the commit subject.

The bot prepares the release notes in its release PR before publication. It groups squash commit subjects since the previous release by type and marks breaking changes.

The nightly **Release** workflow runs at 02:17 UTC and publishes new builds of `main` to `@losoft/taube@next`. For an earlier build, run **Release** from `main` with `publish_next` selected. See the [release instructions](releasing.md#publishing) for the command.

Merging the bot's release PR publishes the stable package to `@losoft/taube@latest`. The publish job waits for npm's version metadata and verifies the tarball's integrity. Then the workflow creates the GitHub Release from the approved notes.

[Taube README](../README.md) · [Installation](installation.md) · [CLI reference](cli.md)
