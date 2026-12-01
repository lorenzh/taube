# Development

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

When a merge changes the npm package, CI publishes a new npm version. For this check, CI ignores the root README, version numbers, and development metadata. [Contributor instructions](../AGENTS.md)

[Taube README](../README.md) · [Installation](installation.md) · [CLI reference](cli.md)
