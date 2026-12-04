# Development

Run the checks from a local copy of the repository.

```sh
bun install --frozen-lockfile
bun run check
bun test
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

Ordinary pushes to `main` attempt to publish `X.Y.Z-next.N` to `next`. The workflow selects this path when `CHANGELOG.md` is unchanged. Merging the bot's release PR publishes the stable version to `latest`. The workflow creates the GitHub Release from the approved notes after verifying the published tarball's integrity on npm.

`@losoft/taube@next` points to the last successfully published prerelease from an ordinary push to `main`. Install `@losoft/taube@latest` for the stable version. [Contributor instructions](../AGENTS.md)

[Taube README](../README.md) · [Installation](installation.md) · [CLI reference](cli.md)
