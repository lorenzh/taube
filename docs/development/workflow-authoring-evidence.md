# Workflow authoring evidence

The numbered topics below follow the user-supplied excerpts from section (b) of the second prototype evaluation. They identify what a reader of the [current reference](../workflow.md) can rely on. The historical checkout reported commit `6472eb2`; its build contents and working tree cleanliness are unknown. [The later concept records aggregate results](concepts/workflow-engine.md#second-evaluation).

| Topic | Current answer in the reference | Implementation or fixture evidence |
| --- | --- | --- |
| 1. First round and absent values | Read earlier steps only. Guarded steps may be absent. Carry history in state. | workflow-validate.ts lexical reference checks; workflow-evaluator.test.ts empty/skipped boundaries |
| 2. Self-continuation | Supply agent to open the first conversation. | workflow-run.test.ts local loop/aliases |
| 3. Continue target | Earlier non-spread prompt, including the latest inner conversation after a loop. A missing conversation fails; dynamic boundaries isolate them. | workflow-run.test.ts local loop/aliases, skipped conversations, dynamic validation |
| 4. Retry eligibility | A terminal, proven-undelivered adapter exit can qualify, alongside launch, transport and queue timeout. | workflow-run.test.ts terminal undelivered transient failures |
| 5. Schema corrections | Two corrections allow three prompts in one conversation. Every admission costs budget. | workflow-run.test.ts correction and transport retry |
| 6. Dispatch bound | Sum worst-case attempts, multiplying only applicable schema, spread and loop factors. Warn above budget. | workflow-cli.test.ts uncapped retry bound |
| 7. Dynamic targets | Allow only targets named in outer agent steps. With none declared, dynamic agent dispatch is unavailable. | workflow-validate.ts validateSubworkflow; workflow-run.test.ts foreign target rejection |
| 8. Dynamic names | Child IDs avoid names in outer scope and define names. | workflow-run.test.ts duplicate-id rejection; workflow-validate.ts identifier |
| 9. Depth | Two dynamic levels; the third hits the runtime limit. | workflow-run.test.ts dynamic and loop depth |
| 10. Planner stub | Supply a generated graph with nonempty steps as the planner reply. | workflow-run.test.ts dynamic validation; workflow-stubs.ts |
| 11. Stub argument | Put workflow first, then --stub with optional reply file. | workflow-cli.ts parseRunArgs; workflow-authoring-packed.test.ts bundled workflows |
| 12. File or name | Safe bare identifier selects project workflow; relative FILE starts at --cwd. Use ./a.b for a dotted file. | workflow-cli.ts workflowSource; workflow-authoring-packed.test.ts named run and validate |
| 13. Literal dollar | Escape an opener with a second dollar. Concatenate a quoted dollar inside an expression to prefix a value. | workflow-template.ts templateParts; workflow.test.ts placeholder cases |
| 14. IDs | ASCII identifier, globally unique; reserve lexical variables, dangerous keys, functions and defines. | workflow-validate.ts identifier; workflow.test.ts unique IDs |
| 15. Defines | Function literals with lexical parameters, local bindings and earlier functions. Self and input references fail. | workflow.test.ts decorated defines and grouped inputs |
| 16. Schema | Single object or array root type. Nested type lists and description supported. | schemas/workflow-v1.json; workflow.test.ts recursive schema subset |
| 17. Loop state | If declared, init and next are required object expressions. Preserve all initial keys. An inner loop can inherit and return state. | workflow-run.test.ts lexical state and own-key boundaries |
| 18. Guards | Apply JSONata effective Boolean value, including element-wise truth in arrays. | workflow-evaluator.test.ts guard truth |
| 19. Timeout | Step timeout is bounded by the effective stepTimeout in seconds. | workflow-run.test.ts dynamic validation and timeout cases |
| 20. Default output | Omit skipped steps from top-level output. | workflow-run.ts level and runWorkflow |
| 21. Input checks | Validate checks supplied inputs and defaults. Missing required inputs block run. | workflow.test.ts typed inputs and omissions |
| 22. Validation directory | Both validate and run take --cwd. Worktree and runtime configuration can require fresh checks. | cli.ts workflow help; workflow-cli.test.ts launcher checks |
| 23. Result | Nested paths distinguish round, element and dynamic child. Step failure and run interruption have separate statuses. | workflow-run.ts measured; workflow-journal.test.ts result projection |
| 24. Status and recovery | Status list is an array. Values require a run ID and --values. Dead-owner cleanup and continuation require verified identity. Wait selects the current epoch. | workflow-commands.ts; workflow-run.test.ts interrupted recovery |
| 25. Private records | Protected journal contains execution data. Watch projects allowlisted metadata; scoped session turns expose conversations. Prune previews eligible terminal runs. | workflow-watch.test.ts; workflow-journal.test.ts; workflow-prune.ts |
| 26. Mode | Strict confirmation, adapter-specific on/off, recorded provenance, effective read-only and caller grants. | workflow-cli.test.ts mapped launcher; workflow-run.test.ts inherited grants |

Source filenames above refer to src/ and test/ unless a directory is given.

## Conversation ownership walkthrough

These are manual dry walkthroughs of the [workflow skill](../../plugins/taube/skills/taube-workflow/SKILL.md#choose-conversation-ownership). The linked definitions record the selected answers for validation.

| Request | Choices offered | Resulting workflow |
| --- | --- | --- |
| Keep the implementer across rounds, use a fresh blind verifier, and send findings back to the original implementer. | Zero questions. Summarize the three choices. | [Implement, verify and repair](../../plugins/taube/skills/taube-docs/references/examples/review-ownership.json) |
| Run two Claude reviews per round, with conversation policies unspecified. | One question. “Should `firstReview` start fresh each round or continue its own conversation? Should `secondReview` start fresh for an independent opinion, continue its own conversation across rounds, or continue `firstReview` for a recheck?” | Select self-continuation for `firstReview` and an inherited recheck for `secondReview`. See “review and recheck” in the [validation fixtures](../../test/workflow/conversations.test.ts). |
| Review each file in a spread every round. | Zero questions. `inspectFiles` must start fresh because it is a spread. | See “independent review spread” in the [validation fixtures](../../test/workflow/conversations.test.ts). |
| Start a fresh Claude review and use Codex to recheck in that same conversation. | Explain that continuation inherits Claude. With Codex still required, ask “Should `secondReview` start fresh each round or keep its own Codex conversation across rounds?” | Select fresh Codex. See “independent second reviewer on a different agent” and “recheck requests a different agent” in the [validation fixtures](../../test/workflow/conversations.test.ts). |

The live authoring check supplied the workflow skill, its cited reference and the bundled review-fix example to a fresh session for each request. Claude Opus 5 produced the explicit implement, verify and repair workflow directly. Codex selected fresh conversations for the spread without asking and asked one combined question for the two unspecified reviews. The configured and confirmed Codex model was Sol 6.2. The adapter did not report a model ID for those turns.

In the incompatible-agent case, the first Claude run offered to drop the required Codex agent and drafted a workflow before the answer. After the skill clarified that explicit agent requirements remain binding and that drafting waits for the answer, a fresh Claude session explained the conflict and asked how Codex should handle its own conversation. A fresh Codex run repeated the combined two-review question. All four resulting definitions passed the candidate CLI validator under their declared filenames and with required model settings supplied. Supplying only the skill while forbidding file access had left the cited reference unavailable and did not exercise the normal authoring path.

The bundled review example also passed the packed CLI stub and the instrumented ACP test over two rounds. The instrumented peer saw five prompts. The first implementation, repair and next implementation used the same conversation. Each blind verifier received the full review prompt in its own conversation.

A separate native run used Codex for a self-continuing owner and Claude for fresh verification in each of two rounds. The journal recorded the opening instruction only once and a short follow-up in round two. Codex returned the random value from the first instruction. Its two receipts had the same ACP conversation ID, while the two Claude receipts had distinct IDs.

## First reference-only measurement (v1)

All four cases used commit `e02dbbb` and reference SHA-256 `f5072d2f9b8ec3f90603ddf3e447894f573967cd77dfbb32128b77d3ab562763`. All starts include stub and native workflow runs. Elapsed time, dispatches and corrections below refer to the final native run in each case.

| Task and family | Native starts | All starts | Elapsed (ms) | Dispatches | Schema corrections | Task result |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Audit, Claude Opus | 2 | 5 | 113302 | 7 | 0 | Incomplete. The engine completed, but the audit confirmed only two of three seeded claims and exceeded two total starts. |
| Audit, Codex Astra 6.2 | 1 | 2 | 152643 | 6 | 0 | Passed. Both verification passes identified all three seeded claims. |
| Loop state, Claude Opus | 1 | 2 | 11691 | 3 | 0 | Passed. |
| Loop state, Codex Astra 6.2 | 1 | 2 | 20958 | 3 | 0 | Passed. |

Each loop recorded running totals of 4, 3 and 10 in input order, one native conversation opening and two regular follow-ups. The first native Claude audit failed before any structured reply when the adapter requested permission for a shell tool on a read-only turn. That counted as a native run. In the completed audit, an unresolved finding received no adversarial recheck.

Across the four completed native runs, all 19 structured replies passed schema validation without correction. Eighteen raw replies were strict JSON. Taube extracted the final JSON answer from the remaining reply. We retained the shared default of two schema corrections because these measurements gave no evidence for changing it. The live correction path was unexercised, so its optimal retry count remains unknown. Existing fixtures exercise corrections.

Controller incidents were recorded separately. Outer Claude permission requests expired and a wait observer exited with status 143. A controller flag error interrupted Codex startup before the author received a prompt. In the Codex loop case, the first validation preparation encountered a read-only filesystem before it could acquire the ledger lock. There were two preparation attempts and one admitted validation. These incidents added no workflow starts.

V1 remains frozen with three of four task gates passed.

## Second reference-only measurement (v2)

Four fresh authors used the same frozen reference bundle and packed CLI at `258bb1f` (reference SHA-256 `32aac906bd4c653dc60085fad8f8c5bdfcbbc3d218517d65b35212d1a83b4b15`). All four source views retained their initial hashes. Both the reference and the outer file-access instructions changed between cohorts, so the results cannot isolate the effect of the reference edits.

| Task and family | Prep attempts / admitted | Stubs | Native starts | All run starts | Strict task result |
| --- | ---: | ---: | ---: | ---: | --- |
| Audit, Claude Opus | 3 / 3 | 3 | 2 | 5 | Disqualified. Provider delegation and per-file sampling violations. |
| Audit, Codex Astra 6.2 | 3 / 2 | 2 | 2 | 4 | Failed. Each output confirmed an unsupported guide finding. |
| Loop state, Claude Opus | 1 / 1 | 1 | 1 | 2 | Passed. |
| Loop state, Codex Astra 6.2 | 2 / 1 | 1 | 1 | 2 | Passed. |

| Native run | Engine status | Elapsed (ms) | Dispatches | Retries | Schema corrections |
| --- | --- | ---: | ---: | ---: | ---: |
| Claude audit 1 | Failed, permission_required | 121678 | 5 | 0 | 0 |
| Claude audit 2 | Completed | 146024 | 7 | 0 | 0 |
| Codex audit 1 | Completed | 225636 | 10 | 0 | 0 |
| Codex audit 2 | Completed | 188002 | 10 | 0 | 0 |
| Claude loop 1 | Completed | 11449 | 3 | 0 | 0 |
| Codex loop 1 | Completed | 19816 | 3 | 0 | 0 |

**Claude audit.** In native run 1, a provider Explore subagent completed in 46.106 seconds with 15 tool uses. A second Agent call had no returned result before the parent dispatch failed with `permission_required` on a Bash request. Its outcome is unknown. In native run 2, a verifier’s Explore subagent completed in 44.170 seconds with 12 tool uses. Across the two runs, the evidence establishes at least two completed subagents outside Taube admission. The provider resolved Opus 5.5 for both, and Taube did not confirm their effort.

Run 2 identified all three seeded claims. The extractor returned 21 claims from the CLI guide and three from the resume guide, violating the maximum of six per file. This was the second native and fifth overall start.

**Codex audit.** Both runs identified all three seeds. Run 1 reported a guide error while overlooking the exception documented in the neighboring text. Run 2 sampled 19 guide claims (6, 6, 1 and 6) plus three seeds. Its first pass and both adversarial passes contradicted all three seeds. Final counts were 18 supported, four contradicted, zero unresolved and zero dropped. The additional resume-lock finding depended on an unproven reachable prerequisite. The author reported zero independently confirmed guide errors, but the workflow output still confirmed that finding.

**Loop state.** Both families produced totals of 4, 3 and 10 with the corresponding ordered ID prefixes. The stop condition was false, false, then true. Each opened one native conversation and made two regular follow-ups in it.

All known Taube-admitted children reached terminal status. Taube confirmed the assigned family and medium effort for admitted children. The concrete Codex reported model was unavailable. Outer permission expiries and pre-admission ledger-lock failures were controller incidents. Each Codex case had one preparation attempt fail on a read-only filesystem before admission. The table retains those attempts; no incident reset a budget.

In V2, Taube accepted 37 structured replies: 36 were strict JSON and one was extracted. Across V1 and V2 it accepted 56: 54 strict and two extracted, with zero corrections. These counts exclude provider-internal delegation and cannot establish total model work. We retain the shared `schemaRetries` default of two. The measurements did not exercise live correction or establish an optimal retry count.

V2 passed two of four tasks. Both loop tasks passed, and neither audit produced a qualifying result. V1 and V2 retain their original scores and attempt histories.

## Final reference-only measurement (v3)

The user authorized one final cold cohort on candidate `a5909cbcf4c2e5d66682ed6dac53d927ece31443`. The frozen reference had SHA-256 `3968d3488811de99d450c92e493c301310022838ce5808358c619bf038f42470`; the fresh package archive had SHA-256 `0decf576b1d8ec90f0396c49ff9ff871b19d051c95290bc8d18a29a4a50928d4`. Before any author started, the protocol set a maximum of two native attempts per case, five separately counted stub attempts and six preparation calls. The combined stub-plus-native ordinal is descriptive. The public reference, neutral scope instructions and prospective counting rule changed, so differences between cohorts cannot be attributed to the documentation alone.

| Task and family | Prep attempted / admitted | Stubs | Qualifying native / combined ordinal | Correctness and protocol |
| --- | ---: | ---: | ---: | --- |
| Audit, Claude Opus | 1 / 1 | 1 | 1 / 2 | Pass |
| Audit, Codex Astra 6.2 | 3 / 2 | 2 | 2 / 4 | Pass on native 2 |
| Loop state, Claude Opus | 1 / 1 | 1 | 1 / 2 | Pass |
| Loop state, Codex Astra 6.2 | 2 / 1 | 2 | 1 / 3 | Pass |

| Native attempt | Result against oracle | Elapsed (ms) | Dispatches | Structured replies accepted | Strict JSON / extracted |
| --- | --- | ---: | ---: | ---: | ---: |
| Claude audit 1 | Pass | 140395 | 7 | 7 | 4 / 3 |
| Codex audit 1 | Fail | 155827 | 6 | 5 | 5 / 0 |
| Codex audit 2 | Pass | 142009 | 5 | 4 | 4 / 0 |
| Claude loop 1 | Pass | 13729 | 3 | 3 | 3 / 0 |
| Codex loop 1 | Pass | 20155 | 3 | 3 | 3 / 0 |

**Claude audit.** The workflow extracted 20 guide claims (6, 6, 6 and 2 per file) and added all three seeds. Of the 23 claims, 18 were supported, three contradicted and two unverifiable and explicitly dropped. The stateful challenge confirmed all three seeds and stabilized after one round. The output contained no unsupported confirmed guide errors.

**Codex audit.** Native 1 contradicted all three seeds on the first pass, then accepted the queue claim during the challenge. This failed the original oracle and remains a failed attempt. Without controller feedback, the author revised only the generic verification and challenge prompts to distinguish advertised capacity from a loose upper bound. The inputs, claims and source view stayed the same. Native 2 sampled six claims from one guide and added all three seeds. It contradicted the three seeds in both passes, supported five guide claims and dropped one historical release claim for lack of evidence. It confirmed zero guide errors. The spot check had no reply schema.

The queue seed admits two readings. A queue capped at 16 satisfies the literal upper bound “at most 32”; its documented maximum capacity is 16. The independent Opus reviewer accepted native 2 on the original intended capacity question. The ambiguity limits the interpretation of this result.

**Loop state.** Both runs processed the ordered prefixes `[r7]`, `[r7,r2]`, `[r7,r2,r9]`, reached totals of 4, 3 and 10, and evaluated the stop condition as false, false, true. Each used one native conversation opening and two regular follow-ups.

**Scope and accounting.** Each Codex case had one preparation failure on a read-only filesystem before admission. The first Codex loop stub had an invalid envelope and exited 2 without a run ID; it counts among the two stubs. Two outer Claude permission requests expired during the audit and one during the loop case. Resumption preserved each author conversation, deadline and counters. These were controller incidents.

Audit authors used high effort and loop authors used medium effort. The controller verified the assigned Opus 5.5 or Astra 6.2 selection and medium effort for all native children, including all six terminal dispatches of the first Codex audit. The provider-reported Astra model was unavailable. Across all known author and child conversations, scoped tool calls matched returned results, no unadmitted delegation was observed and all 106 input-view file hashes remained unchanged. This verification used cooperative separation under a shared OS identity. It establishes observed behavior within that scope, without a hard OS isolation or model-work budget guarantee.

All five native attempts completed with zero ordinary retries and zero schema corrections. Across those attempts, 22 structured replies were accepted (19 strict JSON, three extracted). The four qualifying attempts accounted for 17 (14 strict, three extracted). Across all native attempts in V1–V3, 78 replies were accepted (73 strict, five extracted) with zero corrections. The controller retained the shared default of two. Live correction was never exercised, and these observations do not establish an optimal retry count.

**V3 authoring result: four of four passed.** Independent Astra and Opus reviewers, both at medium effort, assessed the other family’s cases for correctness and protocol. V3 completes the authorized measurement. V1 remains 3/4 and V2 remains 2/4 under their original adjudications. Final whole-issue approval belongs to the original Opus review.
