# Agent Instructions

Taube provides native plugins for Codex, Claude Code and Grok; its CLI dispatches to coding agents over ACP.

## Package Manager
- Use **Bun** (version in `package.json` `packageManager`): `bun install --frozen-lockfile`

## Commands
| Task | Command |
|------|---------|
| Test file | `bun test test/<name>.test.ts` |
| Biome + TypeScript | `bun run check` |
| Build `dist/` | `bun run build` |
| All tests | `bun test` |
| Native plugin install tests | `TAUBE_TEST_NATIVE_PLUGINS=1 bun test test/plugins.test.ts` |
| Mixed-version SSH dispatch | `TAUBE_TEST_PRE_ORIGIN_CLI=/absolute/path/to/older/dist/cli.js bun test test/remote-hosts.test.ts -t 'mixed-version SSH dispatch'` |
| Claude terminal test (Linux, tmux) | `TAUBE_TEST_CLAUDE_TUI=1 bun test test/detach.test.ts -t 'Claude terminal forwards'` |

Run `bun run build`, `bun run check` and `bun test` before proposing a change.

## External References
| Need | File |
|------|------|
| Contributing, PR rules | `CONTRIBUTING.md` |
| Development, testing, conventions | `docs/development/README.md` |
| Architecture, module map | `docs/development/architecture.md` |
| Code structure rules | `docs/development/code-structure.md` |
| Release, merging, publishing | `docs/development/releasing.md` |
| Security policy | `SECURITY.md` |

## Key Conventions
- Write TypeScript: CLI in `src/` with tests in `test/`; plugins in `plugins/taube/`.
- `bun test` only runs `test/`; `plugins/taube/tests/` uses Claude Code's `claude-code/testing` runtime and runs in CI through `claude plugin test plugins/taube`. `test/test-roots.test.ts` fails on a test file outside `test/` that its allowlist omits.
- Follow `docs/development/code-structure.md`: new modules go into a folder of `src/`, stay small, keep logic apart from output, reuse `src/shared/`, and comment what the code cannot say. `bun run check` enforces most of it; never add a file to the legacy exception lists in `biome.json`; `test/biome-exceptions.test.ts` fails when one grows.
- Name every new file of `src/` in `docs/development/architecture.md`; `test/architecture.test.ts` checks it.
- Use each host's native plugin format.
- Use the pinned ACP SDK for dispatch; a new dispatch opens a fresh session. A follow-up to a running session queues a turn on its existing runner.
- Edit user guides in `plugins/taube/skills/taube-docs/references/`; each guide has a symlink of the same name in `docs/`. Development documents go in `docs/development/`.
- `src/contract.ts` is public API (`@losoft/taube/contract`): it imports no other `src/` module, and a breaking change to its types needs `!` in the PR title.
- Do not edit versions, plugin versions or `CHANGELOG.md`; the release workflow owns them.
- Do not push to `release/next`; the release workflow owns it.
- PR title: `type(scope)!: description`; scope optional; `!` only for breaking changes; it becomes the squash subject.
