# Task 01: Effort inventory

**Origin:** plan
**Path:** normal
**Status:** open
**Verify attempts:** 0 / 3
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

- [ ] C1: `surfaces --models --efforts` adds `efforts` per target (model → effort IDs, `[]` without an effort option, `null` plus `effortError` for a failed query); `--efforts` without `--models` is a usage error; target argument and `--cwd` work — verified by a new test under `bun test`.
- [ ] C2: The inventory function returns a cached entry keyed by target, resolved launcher command with arguments and effective `CODEX_PATH`; it probes when missing or older than 24 hours; `surfaces --models --efforts` refreshes what it probed — verified by a new test under `bun test`.
- [ ] C3: A `.acpxrc.json` launcher is probed on every call and never cached; a failed probe leaves no stale entry and reports the target as unavailable — verified by a new test under `bun test`.
- [ ] C4: Probe sessions send no prompt and create no session record; model discovery keeps its 15 second deadline, effort probing has a 60 second deadline per target, abort stops the adapter; output of `surfaces` and `surfaces --models` without `--efforts` is unchanged. The probe accepts an environment-variable name to remove from the adapter environment (used later by auto dispatch) — verified by a new test under `bun test`.
- [ ] C5: `taube --help` and `docs/cli.md` describe `--efforts` and mark it experimental; `bun run check`, `bun run build`, `bun test` pass.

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

**Verifier:** pending
**Verdict:** pending

## Task review

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Rules in force obeyed? | | |
| 2 | Stayed inside the surface? | | |
| 3 | Work finished? | | |
| 4 | Diff legible without author reasoning? | | |

**Verdict:** pending

| Note | Mark | Why |
|---|---|---|
