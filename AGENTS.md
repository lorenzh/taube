# Taube repository instructions

Taube provides native plugins for Codex, Claude Code, Grok, and Cursor. The plugins use the `acpx` CLI to run coding agents.

- Use the native plugin format for each host.
- Use the pinned `acpx` CLI for default dispatch. Test the opt-in direct ACP client against the same CLI contract before switching the default.
- Write TypeScript. Use Bun to install dependencies, build and run tests.
- Run `bun run check` for Biome and TypeScript checks.

## Merging a change

Open a pull request against `main`. Every merge advances the project and its native plugins by one patch version. The version workflow prepares this change on the pull request branch. If another pull request merges first, update your branch with the latest `main` and wait for the checks on the updated commit.

For a fork, apply the bump in the fork before merging. With `upstream/main` pointing at the current Taube base, run the following command and commit the changed manifests to the pull request.

```sh
bun scripts/version.ts write "$(git show upstream/main:package.json | jq -r .version)"
```

## Publishing the npm package

On a push to `main`, `prepare-patch.yml` builds and packs both ends of the push.
It compares the installed CLI, runtime metadata, plugins, marketplaces, and other
packed files. Changes limited to the root README, synchronized versions, or
development metadata skip npm publication. The first switch from the private
package to `@losoft/taube` triggers a release.

For the first release, a maintainer with publish access to the `@losoft` scope
can download the `taube-npm-<commit>` artifact from that push, extract
`taube.tgz`, and run `npm publish ./taube.tgz --access=public --ignore-scripts`
with their npm account and 2FA. Use that exact tarball so CI can verify its
registry integrity on retry.

In the npm package settings, add a GitHub Actions trusted publisher for
`lorenzh/taube`, workflow filename `prepare-patch.yml`, with direct
`npm publish` permission. Leave the environment field empty. The build and PR
jobs have no npm credentials. Only the publish job on a push to `main`
requests an OIDC token. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

Rerun the failed job on the original push after bootstrap or a registry error.
A matching SHA-512 integrity value completes the run. A different value for
the same version requires a new patch. Missing older versions publish under
the `backfill` tag so `latest` keeps its newer version.
