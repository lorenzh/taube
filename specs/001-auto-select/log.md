# SDD log

| When | Step | Outcome | Artifact | By | Next |
|---|---|---|---|---|---|
| 2026-12-02 | Specify research | Done: read at e619c61, request still absent; worktree created on branch feature/auto-select | spec.md | spec author | Interview |
| 2026-12-02 | Concept research | Done: two researchers (claude-opus-5-5 high as native subagent; gpt-6.2-sol high through Taube), disagreements checked by the author | concept.md | spec author | Interview |
| 2026-12-02 | Specify agreement | Done: publication as draft PR confirmed by the user; other policy proposed, run-only, confirmed by Spec approval | spec.md | spec author | Cold challenge |
| 2026-12-02 | Cold challenge | Done: not-ready; requested and effective gpt-6.2-sol / high (Taube session 8e53def4); 12 blocking findings resolved in the spec | spec.md | spec author | Focused recheck |
| 2026-12-02 | Focused recheck | Done: not-ready; effective gpt-6.2-sol / high (Taube session fccd29d6); 4 blocking items resolved by the author afterwards, unverified | spec.md | spec author | Spec publication |
| 2026-12-02 | Spec publication | Awaiting approval: draft https://github.com/lorenzh/taube/pull/14, observed head 3e02718, target main, draft true, presented 6d5ecf8, attempts 1/3, evidence `gh pr view 14` | spec.md, pr.md | spec author | Spec approval |
| 2026-12-02 | Later slices filed | Done: issues #15, #16, #17 for slices 2 to 4, each depending on #14 | concept.md | spec author | Spec approval |
| 2026-12-02 | Spec approval | Done: lorenzh approved 6d5ecf8 with variant A (all workers through Taube); push and updates of PR #14 allowed, no merge | spec.md | main session | Plan |
| 2026-12-02 | Plan | Drafted: four tasks | plan.md | main session | Plan review |
| 2026-12-02 | Baseline | Done: captured at f3c4234, check and build pass, 184 tests pass, 3 skip; usage captures recorded for claude, codex, grok | baseline.md, evidence/ | main session | Plan review result, then packets |
| 2026-12-02 | Plan review | Done: needs-correction; effective claude opus high (Taube session 162ccc5d); 2 blocking and 12 other findings accepted or resolved; five tasks | plan.md | main session | Preparation |
| 2026-12-02 | Preparation | Done: five packets compiled with coverage; execution decision D1 | tasks/, spec.md | main session | Task 01 implement |
| 2026-12-02 | Task 01 attempts 1 and 2 | not met (C1-C3, then C3); diff of attempt 2 saved, task paths restored for the last attempt, implementer raised to gpt-6.2-astra high | tasks/01-inventory.md, evidence/task01-attempt2.patch | main session | Task 01 attempt 3 |
| 2026-12-02 | Task 01 | Done: effort discovery and cache verified, met and clean on attempt 3 | tasks/01-inventory.md | verifier | Task 02 |
| 2026-12-02 | Task 02 packet repair | Done: added the B28 fallback for the provider model ID as C7 (found in the attempt 1 implementer report) | tasks/02-selection.md | main session | Task 02 attempt 2 |
| 2026-12-02 | Task 02 attempts 1 and 2 | not met (C4 both times); diff of attempt 2 saved, task paths restored for the last attempt, implementer raised to gpt-6.2-astra high | tasks/02-selection.md, evidence/task02-attempt2.patch | main session | Task 02 attempt 3 |
| 2026-12-02 | Spec amendment A1 | Done: user asked for an `acp` decision adapter and confirmed the proposal ("Ja, ergänzen"); B37–B42 added, coverage extended, packet compiled with state and baseline left to fill at start; no cold challenge; commit 431a56d and the following one | spec.md, plan.md, tasks/06-acp-adapter.md, pr.md, concept.md | second main session | Continue task 02 attempt 3; task 06 after task 05 |
| 2026-12-02 | Amendment A1 confirmed | Done: lorenzh confirmed A1 and task 06 in the orchestrating session ("das zählt als bestätigung") after pulling the branch; work resumed | spec.md, tasks/06-acp-adapter.md | main session | Task 02 attempt 3 |
| 2026-12-02 | Task 02 attempt 3 | not met (C3, C4, C7); attempt limit 3/3 reached. Terminal failure disposition: PR #14 stays a draft marked incomplete; tasks 03-06 not started; attempt 3 diff saved | tasks/02-selection.md, evidence/task02-attempt3.patch | main session | User decision |
| 2026-12-02 | Amendment A2 | Done: lorenzh chose the extra attempt: task 02 attempt 4 of 4, verifier session 52bce5dd resumed, blocking bar for tasks 02-06 | spec.md, tasks/ | main session | Task 02 attempt 4 |
| 2026-12-02 | Task 02 attempt 4 | not met (C3/C7: numeric provider model field; C4: switch reply without currentValue); limit 4/4 reached. Resumed verifier session confirmed effort medium, not the agreed high. PR stays an incomplete draft; tasks 03-06 not started; diff saved | tasks/02-selection.md, evidence/task02-attempt4.patch | main session | User decision |
| 2026-12-02 | Task 02 accepted | Owner accepted task 02 with two known defects (A3); implementation of attempt 4 committed; defects go to the branch review | spec.md, tasks/02-selection.md | main session | Task 03 implement |
| 2026-12-02 | Task 03 | Done: record store, scoped records CLI and prune verified, met and clean on attempt 1 | tasks/03-records.md | verifier | Task 04 |
| 2026-12-02 | Task 04 attempts 1 and 2 | not met (attempt 2: C2, C5); owner chose a targeted correction for the last attempt (A4) | spec.md, tasks/04-dispatch.md | main session | Task 04 attempt 3 |
| 2026-12-02 | Task 04 attempt 3 | not met (C5: three findings); limit 3/3 reached. PR #14 stays an incomplete draft; tasks 05-06 not started; diff saved | tasks/04-dispatch.md, evidence/task04-attempt3.patch | main session | User decision |
