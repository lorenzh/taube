# Releasing Taube

Maintainer procedures for merging, the release PR and publishing.

## Merging a change

Open a conventional pull request against `main` and use a squash merge.
Require the `CI guard` and `Conventional PR title` statuses.

## Release pull request

Leave versions and `CHANGELOG.md` to the release workflow. Ordinary pushes to
`main` refresh the bot-owned PR from `release/next` and dispatch CI and title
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

Before merging the release PR, check that the documentation describes every
change in its release notes: `README.md`, the guides in `docs/`, and the
shipped skills in `plugins/taube/skills/`. Most files in `docs/` link to
`plugins/taube/skills/taube-docs/references/`; edit them there. Fix any gap in
a normal PR to `main` first. That push refreshes the release PR.

GitHub holds the `pull_request` workflow runs on the bot-owned release PR
until a maintainer approves them. Before merging, approve and run the waiting
**CI** and **PR title event** runs on the PR. Then wait until
**Build and test** passes on the release commit together with `CI guard` and
`Conventional PR title`. The CI run that the release workflow dispatches
reports `CI guard` but does not add **Build and test** to the PR. A merge
state of `UNSTABLE` with **Build and test** missing means the runs are not
approved yet; `gh run list --branch release/next` lists them as
`action_required`.

Merge the release PR when the notes and required statuses are ready.
`prepare-patch.yml` packs and smoke-tests the exact release commit and publishes
the stable version of `@losoft/taube` to `latest`. After any upload, the publish
job waits for npm to report the version's SHA-512 integrity. If metadata is missing or a lookup fails,
the job retries after 2, 4, 8, and 16 seconds, then every 30 seconds for a
total of five minutes of waiting. The publish job has a 15-minute timeout.
It fails immediately if the reported integrity differs
from the packed tarball's.

Once the stable publish job succeeds, the workflow creates the GitHub Release
with the approved changelog text. It then opens the next patch PR. Wait for
successful publication before preparing a second release.

The **Release** workflow runs a nightly build at 02:17 UTC. It publishes
`X.Y.Z-next.N` to `@losoft/taube@next` when `main` has a new source commit.
`X.Y.Z` is the next patch and `N` is the workflow run number. The workflow
skips a commit already on `next` and a commit that publishes a stable release.

To publish `next` early, run **Release** from `main` with `publish_next`
selected, or run this command:

```sh
gh workflow run prepare-patch.yml --ref main -f publish_next=true
```

This mode leaves the release PR and npm `latest` tag alone. To change the
release PR version, leave `publish_next` cleared and select a `bump`.

Keep `prepare-patch.yml` configured as the npm trusted publisher workflow,
with direct publish permission and no environment name. Only the npm publish
job requests an OIDC token. If npm accepts the upload but verification times
out, rerun the publish job on the original commit. A matching published
version lets the job finish without uploading again. You can also rerun a
failed GitHub Release job on the original commit.
