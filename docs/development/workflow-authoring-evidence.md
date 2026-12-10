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

V1 remains frozen with three of four task gates passed. The second reference candidate awaits independent readiness review and four fresh author conversations. Both families retain the same tasks, models, effort, budgets, inputs and criteria. V2 will be scored separately. Overall authoring acceptance remains open.
