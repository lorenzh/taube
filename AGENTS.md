# Taube repository instructions

Taube provides native plugins for Codex, Claude Code, and Grok. The Taube CLI connects to coding agents over the Agent Client Protocol (ACP).

- Use the native plugin format for each host.
- Use the pinned ACP SDK for dispatch. Each invocation starts an adapter and opens a fresh session.
- Write TypeScript. Use Bun to install dependencies, build and run tests.
- Run `bun run check` for Biome and TypeScript checks.

## Merging a change

Open a conventional pull request against `main` and use a squash merge.
Require the `CI guard` and `Conventional PR title` statuses.

## Release pull request

Leave versions and `CHANGELOG.md` to the release workflow. Each push to `main`
refreshes the same bot-owned PR from `release/next` and dispatches CI and title
checks. The PR contains the next version and notes for every change since the
last published release. A PR with an empty release range stays a draft.

To change the next version, run **Release** from `main` with `bump` set to
`patch`, `minor`, or `major`. The selection persists on the release branch
until merge. Run the workflow with the default `patch` to reset the selection.

Require branches to be up to date before merging to `main`, and enable **Allow
GitHub Actions to create and approve pull requests** in the repository Actions
settings. Use squash merges and keep `release/next` reserved for the workflow.
When deploying this workflow, update any open PR branches that still carry an
old automatic version bump.

## Publishing

Merge the release PR when the notes and required statuses are ready.
`prepare-patch.yml` packs and smoke-tests the exact release commit, publishes
`@losoft/taube`, verifies its SHA-512 integrity, and creates the GitHub
Release with the changelog text from that commit. It then opens the next
patch PR. Wait for successful publication before preparing a second release.

Every other push to `main` publishes the same smoke-tested tarball as
`X.Y.Z-next.N` under the `next` dist-tag, where `X.Y.Z` is the next patch and
`N` is the workflow run number. `latest` and the GitHub Release stay with the
release PR. Install the current `main` with `@losoft/taube@next`.

Keep `prepare-patch.yml` configured as the npm trusted publisher workflow,
with direct publish permission and no environment name. Only the npm publish
job requests an OIDC token. Rerun a failed job on the original release commit
to retry with the same artifact or finish creating the GitHub Release.
