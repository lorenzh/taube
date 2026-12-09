# Contributing to Taube

Search [existing issues](https://github.com/lorenzh/taube/issues) before opening a bug report or feature request. Follow the [Code of Conduct](CODE_OF_CONDUCT.md) and report vulnerabilities through the [security policy](SECURITY.md).

## Set up and check your change

Use the Bun version in [package.json](package.json). Run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run build
bun run check
bun test
```

The [development guide](docs/development/README.md) says what a change must test and lists the [conventions](docs/development/README.md#conventions) that `bun run check` and reviews enforce. The [architecture overview](docs/development/architecture.md) shows which module owns which concern. If your change affects a plugin, keep its host's native plugin format and run the [plugin tests](docs/development/README.md#plugin-tests).

When changing session watch or turn stream output, follow the [Taube Monitor compatibility policy](https://github.com/lorenzh/taube-monitor/blob/main/docs/development/README.md#taube-compatibility-policy).

## Open a pull request

1. Branch from the latest `main` and open a pull request against `main`.
2. Use a Conventional Commits title such as `fix(cli): handle empty input`. Describe the change and how you checked it.
3. Leave package and plugin versions and the changelog to the [release workflow](docs/development/releasing.md#release-pull-request).
4. If `main` advances, update your branch and wait for `CI guard` and `Conventional PR title` to pass on the new head.

Maintainers squash-merge pull requests using the pull request title as the commit subject.
