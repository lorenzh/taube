# Taube repository instructions

Taube provides native plugins for Codex, Claude Code, Grok, and Cursor. The plugins use the `acpx` CLI to run coding agents.

- Use the native plugin format for each host.
- Use the pinned `acpx` CLI for agent calls.
- Write TypeScript. Use Bun to install dependencies, build and run tests.
- Run `bun run check` for Biome and TypeScript checks.

## Merging a change

Open a pull request against `main`. Every merge advances the project and its native plugins by one patch version. The version workflow prepares this change on the pull request branch. If another pull request merges first, update your branch with the latest `main` and wait for the checks on the updated commit.

For a fork, apply the bump in the fork before merging. With `upstream/main` pointing at the current Taube base, run the following command and commit the changed manifests to the pull request.

```sh
bun scripts/version.ts write "$(git show upstream/main:package.json | jq -r .version)"
```
