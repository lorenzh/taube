# Task 01: Effort inventory

**Origin:** plan
**Path:** normal
**Status:** open
**Verify attempts:** 2 / 3
**Compiled against constitution ratified:** no constitution exists
**Complexity:** medium — extends existing discovery
**Implement tier:** sol · **Verify and task review tier:** sol
**Routes:** implement: Taube `codex` `gpt-6.2-sol` high; verify and task review: Taube `codex` `gpt-6.2-sol` high, fresh session
**Fallbacks and limits:** one unchanged retry, then the implementer moves to `gpt-6.2-astra` high (the verifier to `gpt-6.2-astra` high), again with one retry. 3 task attempts; a defective packet gets one repair. At exhaustion the pull request stays a draft marked incomplete.

## Goal

`taube surfaces --models --efforts` reports efforts per model, and a cached inventory module serves auto dispatch.

**Current state:** `surfaces --models` returns `modelIds`/`modeIds` and no efforts (`src/model-discovery.ts`). `probeSession` and `openSession` open a prompt-less ACP session; `sessionConfiguration` (`src/direct-session.ts`) sets a model and reads the effort selector. Discovery depends on the cwd because `.acpxrc.json` can replace the launcher (`src/adapter.ts`).

## Execution decisions

None for this task. New unexpected decisions: decide within the scope below and report each with reason and impact.

# Context packet

## Rules in force

| § | Rule, verbatim |
|---|---|
| AGENTS.md | Write TypeScript. Use Bun to install dependencies, build and run tests. |
| AGENTS.md | Run `bun run check` for Biome and TypeScript checks. |
| AGENTS.md | Use the native plugin format for each host. Use the pinned ACP SDK for dispatch. Each invocation starts an adapter and opens a fresh session. |
| Approved plan | New code lives in `src/auto/`; modules are imported dynamically, so a dispatch without `auto` loads none of them. No new dependency. A dispatch without `auto` behaves and prints as before. |
| Spec, experimental | Everything this feature adds is marked experimental in `taube --help` and `docs/cli.md`: it can change incompatibly or be removed in any release, without a migration of configuration or records. |
| User | Commit messages and PR texts carry no AI attribution lines and no co-author trailers. |
| Repository | Do not change the version in `package.json` or plugin manifests; a workflow does that. Do not edit `specs/` except as named below. |

## Behaviour to deliver (copied from the approved spec; (P) marks approved proposals)

- B8. `taube surfaces --models --efforts` adds, per target, an `efforts` object that maps each advertised model ID to the list of effort IDs the adapter advertises for it. A model without an effort option maps to an empty list. A model whose effort query failed maps to `null`, and the target carries an `effortError`. `--efforts` without `--models` is a usage error. `--cwd` and a target argument work as with `--models`.
  - An auto dispatch uses an inventory cached in the Taube home. The cache key is the target, the resolved launcher command with its arguments, and the effective `CODEX_PATH`. It probes a target when the entry is missing or older than 24 hours (P). `surfaces --models --efforts` refreshes the entries it probed.
  - A target whose launcher comes from a local `.acpxrc.json` is probed on every auto dispatch and never cached.
  - If a probe fails, Taube keeps no stale entry for that target and drops its rungs with the reason `inventory_unavailable`.

## Files to read

| Path | Why |
|---|---|
| `AGENTS.md` | repository rules |
| `src/cli.ts`, `docs/cli.md` | help and documentation style |
| `src/model-discovery.ts`, `src/targets.ts`, `src/adapter.ts`, `src/direct-session.ts`, `src/auth-state.ts`, `src/home.ts` | discovery, launcher resolution, atomic cache writes |
| `test/models-cli.test.ts`, `fixtures/model-agent.ts` | test pattern and fake adapter |

## Files this task may change

- `src/auto/inventory.ts` (new), `src/model-discovery.ts`, `src/targets.ts`, `src/cli.ts`
- `fixtures/model-agent.ts`, `test/models-cli.test.ts`, new tests `test/auto-inventory*.test.ts`
- `docs/cli.md`

**Out of bounds:** everything else, including `package.json`, `plugins/` manifests and other task records.
**Workspace:** `/home/lorenz/projects/taube-auto-select`, branch `feature/auto-select`. Do not push, do not open or edit pull requests, do not dispatch other agents.

## Acceptance criteria

- [x] C1: `surfaces --models --efforts` adds `efforts` per target (model → effort IDs, `[]` without an effort option, `null` plus `effortError` for a failed query); `--efforts` without `--models` is a usage error; target argument and `--cwd` work — verified by a new test under `bun test`.
- [x] C2: The inventory function returns a cached entry keyed by target, resolved launcher command with arguments and effective `CODEX_PATH`; it probes when missing or older than 24 hours; `surfaces --models --efforts` refreshes what it probed — verified by a new test under `bun test`.
- [ ] C3: A `.acpxrc.json` launcher is probed on every call and never cached; a failed probe leaves no stale entry and reports the target as unavailable — verified by a new test under `bun test`.
- [x] C4: Probe sessions send no prompt and create no session record; model discovery keeps its 15 second deadline, effort probing has a 60 second deadline per target, abort stops the adapter; output of `surfaces` and `surfaces --models` without `--efforts` is unchanged. The probe accepts an environment-variable name to remove from the adapter environment (used later by auto dispatch) — verified by a new test under `bun test`.
- [x] C5: `taube --help` and `docs/cli.md` describe `--efforts` and mark it experimental; `bun run check`, `bun run build`, `bun test` pass.

## Baseline commands for this surface

**Captured at:** f3c4234 — docs: plan the automatic selection (code equals origin/main plus version 0.1.13)

| Command | Can this task break it? | Baseline result |
|---|---|---|
| `bun run check` | yes | pass, 63 files |
| `bun run build` | yes | pass |
| `bun test` | yes | 184 pass, 3 skip, 0 fail (plus tests added by earlier tasks) |

**Known-red:** None.

## On success

The verifier writes both verdicts, appends one row to `specs/001-auto-select/log.md`, and commits implementation, this record and the row.

- **Commit:** the task's changed paths, this file, `specs/001-auto-select/log.md`
- **Message:** `feat: auto-select task 01: effort inventory`

## Verify log

| Attempt | Criteria met | Baseline held | Notes |
|---|---|---|---|
| 1 · 2026-12-02 | C4, C5 | Yes | HEAD `678f9bc235a37366624f369b54a169393fe06770`. Implementation diff SHA-256 `5e36b1b1ae993b3ad9f60c35ec8e321d7864a376a865cc3645d65bf8f29181e1` covers the binary diff against HEAD and the two untracked files as additions. `bun run check` passed (65 files), `bun run build` passed, `bun test` passed (194 pass, 3 skip, 0 fail). Focused inventory and surfaces tests passed (16 pass). The full-suite rerun used local sockets, a temporary Taube home, and a PATH with fake launchers only. Earlier runs hit sandbox restrictions and a missing `npx` executable required by a baseline error-path test. |
| 2 · 2026-12-02 | C1, C2, C4, C5 | Yes | HEAD `678f9bc235a37366624f369b54a169393fe06770`. Implementation diff SHA-256 `ebc194ca5a33c03e638a43789cf7e9711b2444d4dfa0397c5847feadcf28785d` covers the binary diff against HEAD and the two untracked files as additions. `bun run check` passed (65 files), `bun run build` passed, and `bun test` passed (197 pass, 3 skip, 0 fail) on an exact temporary copy with loopback access, isolated Taube state and a fake-only adapter PATH. The first test run hit sandbox socket and child-process restrictions. Four focused test controls passed and each temporary mutation failed its corresponding test. An independent cache probe reproduced the C3 failure below. |

**Verifier:** requested Codex `gpt-6.2-sol` high. Effective model and effort unverified.

**Verdict:** not met. C3 fails when a local override or a different resolved launcher fails after the target has a cached result.

- C1 passed. The CLI tests cover per-model lists, empty lists, query failures, usage validation, target selection and relative `--cwd`. Reverting the selector fix in a temporary copy made the latest-snapshot test report `extended-id: null`.
- C2 passed. The tests cover the 24-hour boundary, changes to launcher command and effective `CODEX_PATH`, refresh through the CLI, and independent target and argument key changes. Removing the target partition or omitting the arguments independently made its corresponding test fail.
- C3's prior resolution failure is fixed. Removing target-wide cleanup on resolution failure made the new resolution test fail. The repeated local-override and same-key refresh tests passed. The independent cross-launcher check failed.
- C4 passed. Independent stalled probes returned after 15.012 s and 60.044 s, with both fake adapters reaped and no prompt or session record. The checked-in abort test verified adapter shutdown and environment removal.
- C5 passed. The required commands passed and both the built help and `docs/cli.md` identify `--efforts` as experimental.

## Task review

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Rules in force obeyed? | Yes | The implementation uses TypeScript and the pinned ACP SDK. The built inventory initializer runs only when `probe?.efforts` is set (`src/targets.ts:34`). Dependencies and plugin manifests match HEAD. |
| 2 | Stayed inside the surface? | Yes | All eight implementation paths match the packet. Plain, targeted and all-target surfaces without `--efforts` produced byte-identical output against HEAD with fake adapters. The invalid-target exit and output also matched. Ordinary dispatch passed in the full suite. |
| 3 | Work finished? | No | A failed probe can leave a stale inventory entry for the same target under a different launcher key. |
| 4 | Diff legible without author reasoning? | Yes | The CLI flag, probe lifecycle, cache key and failure branches are visible in the diff. Fixture traces identify model switches and adapter teardown. |

**Verdict:** not clean.

| Note | Mark | Why |
|---|---|---|
| C3 · A failed probe leaves inventory for the target under another launcher | fix | `src/auto/inventory.ts:237` skips the cache key for local overrides. The failure branch at `src/auto/inventory.ts:299–305` deletes the current key when present and clears the whole target only on a resolution error. Seed Codex and Claude entries with fake PATH launchers. Set a Codex `.acpxrc.json` launcher to the fixture's `effort-failure` scenario and call `getInventory`. It returns `inventory_unavailable` and both cache files remain. Remove the override and call again. Codex reuses the old entry with zero adapter launches. Putting a failing `codex-acp` at a different PATH location produces the same result after restoring PATH. As a control, a failing refresh of the original key removed Codex, preserved Claude, and recovery launched Codex once. |
