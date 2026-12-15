# Releasing Taube

Maintainer procedures for merging, the release PR and publishing.

## Merging a change

Open a conventional pull request against `main` and use a squash merge.
Require the `CI guard` and `Conventional PR title` statuses.

The title follows Conventional Commits, for example
`fix(cli): handle empty input`. The scope is optional. Add `!` before the
colon for a breaking change. The title becomes the squash commit subject.

CI checks the build, types, formatting and tests. It also fails a pull
request that changes `CHANGELOG.md` or a package or plugin version.

## Release pull request

Leave versions and `CHANGELOG.md` to the release workflow. Ordinary pushes to
`main` refresh the bot-owned PR from `release/next` and dispatch CI and title
checks. The PR contains the next version and notes for every change since the
last published release. The notes group the squash commit subjects by type
and mark breaking changes. A PR with an empty release range stays a draft.

To change the next version, run **Release** from `main` with `bump` set to
`patch`, `minor`, or `major`. The selection persists on the release branch
until merge. Run the workflow with the default `patch` to reset the selection.

Require branches to be up to date before merging to `main`, and enable **Allow
GitHub Actions to create and approve pull requests** in the repository Actions
settings. Use squash merges and keep `release/next` reserved for the workflow.
When deploying this workflow, update any open PR branches that still carry an
old automatic version bump.

## Publishing

### Release checklist

Merge only after every box is checked and `Conventional PR title` passes on
the release head. Checking the last box triggers the final title check.

- [ ] Read the documentation for every release-note entry. In its coverage row, name the README section, guide section and shipped skill, or enter `n/a` with a reason in each inapplicable cell.
- [ ] Fix every documentation gap, including missing coverage for earlier features, in a normal PR to `main`. Verify the merged fixes on the refreshed candidate.
- [ ] If remote code changed, run `bun run test:remote` and confirm it passed.
- [ ] Pack the candidate and exercise dispatch, wait, follow-up and every new command with real agents. Compare with the last release and confirm no regression.
- [ ] If a public contract changed, check affected downstream consumers and pass the taube-monitor suite against the packed candidate.
- [ ] Approve the waiting CI and PR title event runs. Confirm `Build and test` and `CI guard` passed on the release head.

Read each cited section. A keyword match alone does not establish coverage.
The guides in `docs/` link to `plugins/taube/skills/taube-docs/references/`.
Edit those sources and the shipped skills in `plugins/taube/skills/`.
See the [remote host release check](#remote-host-release-check).

A refresh keeps the checklist and coverage table for the same candidate.
A new release head (including a changed range or version) starts with empty
boxes and a fresh table. Review the new candidate before checking them again.

The dispatched CI run reports `CI guard`. To get **Build and test** on the
release commit, approve the waiting PR runs. Find runs marked
`action_required` with `gh run list --branch release/next`.

### Remote host release check

Before each release that touches remote code, run `bun run test:remote` on a
Linux machine with Docker Compose, OpenSSH, Node, Bun, installed project
dependencies and the `v0.6.0` tag. Prepare the fixture image once with
`docker build -t taube-remote-test:node24 test/remote`. The check packs the
candidate and the tagged older CLI locally, generates temporary SSH keys,
preloads trusted host keys and runs on a private Compose network. It reports
each SSH, placement and Git case and removes the containers on exit. The
ordinary Bun suite uses a fake SSH executable and local Git repositories.

For the shared SSH channel limit reproduction, run
`bun run test:remote --channel-limit`. It starts a fresh client and receiver
with sshd capped at two channels per connection and four Taube job slots.
The check confirms the effective limits, compares connection identities,
and records the exit status, elapsed time, stderr and receiver starts for an
extra session list and dispatch while a watch and a holder occupy the master.
After releasing the holder, it checks that a new dispatch starts once on the
same master and the original watch sees it.

Keep the output even if the check fails. Compare the receiver's sshd log
with the client diagnostics and start counts to see whether sshd refused a
channel and whether OpenSSH opened a separate connection. A nonzero exit
and zero receiver starts alone do not establish channel refusal.

### After merge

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

[Development guide](README.md) · [Architecture](architecture.md) · [Taube README](../../README.md)
