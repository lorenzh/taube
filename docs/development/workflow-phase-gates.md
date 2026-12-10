# Workflow phase gates

The [concept](concepts/workflow-engine.md) records the decisions for #199. The historical IDs below come from normalized excerpts of two evaluations. The original build and working-tree state are unknown. Independent review accepted the functional gates for phases 0–3 on `0f880e756366218e6438b2fdc176da7f36b15288`. The regression index covers all 55 historical IDs. The fresh blind evaluation covered a subset.

## Dispatch and recovery

Phase 0 uses the dispatch fixtures for failure codes, delivery, mode selection, installed targets and worktree ownership in `test/dispatch-io.test.ts`, `test/turn-journal-dispatch.test.ts`, `test/registry.test.ts` and `test/worktree.test.ts`. In `test/session-resume-cli.test.ts`, the dispatch-unsupported case calls `dispatch --session` and checks the failed attempt's source, durable receipt, false delivery and absence of a replacement opening.

For phase 3, the Linux “engine SIGKILL during fanout” test in `test/workflow-run.test.ts` waits for one durable completion and one pending permission. It kills the engine owner, checks that early continuation stays in epoch one, resolves the request, and continues. The finished path retains exactly its original request/session and journal entries. Two admitted dispatches produce two peer entries and two successful elements across both epochs.

## Phase 1 regression index

Locations are lines in the corresponding test files. R = [workflow-run](../../test/workflow-run.test.ts), W = [workflow validation](../../test/workflow.test.ts), E = [evaluator](../../test/workflow-evaluator.test.ts), J = [journal](../../test/workflow-journal.test.ts), V = [CLI](../../test/workflow-cli.test.ts), A = [packed authoring](../../test/workflow-authoring-packed.test.ts), P = [packed worker](../../test/workflow-worker-packed.test.ts). Rows sharing an assertion retain their original IDs. BB numbers are historical ranks, C denotes diagnostic feedback, BR retains reported severity, and D denotes unranked contract differences.

| Historical IDs | Discriminating assertion or contract disposition | Tests |
| --- | --- | --- |
| BB-1, BB-4, C-1, C-5 | Bare identifiers and later or hidden bindings fail. Loop counters are lexical. Outer consumers can read loop.last. Suggested diagnostic wording is optional. | W49,76 |
| BB-2, BR-M5 | Generated prompts default to read-only. Transform and loop values cannot widen an ancestor's edit grant. | R1353,2268 |
| BB-3 | Missing spread normalizes to empty. Reading a skipped binding fails. | E56 |
| BB-5, BB-8, BR-L7 | Zero step timeout fails before admission. Typed defaults must match their declarations. | R2551, W136 |
| BB-6, BR-L1 | Empty spread succeeds with no minimum and fails with positive minOk. | R98,1873 |
| BB-7 | Admission charges retries, corrections and pre-delivery failures. Stubs consume zero native admissions. | R614,641,864,1937 |
| BB-9, BR-M6 | Stop checks terminal state and process identity. Positive control stops a live owned run. | J59,184, R899 |
| BB-10 | Step expiry returns failed, exit 1 and null output and drains the owned child. Run expiry has its own limit. A successful spread sibling survives a step timeout. | R782,804,2551 |
| BB-11 | Two individually successful transforms cross the aggregate output limit. The result has null output and the journal contains no run_output. Smaller control succeeds. | R2583, E97 |
| BB-12a, C-2 | Repeated input reference yields one named diagnostic. Built-in and define collisions identify their categories. | W76 |
| BB-12b, BB-12c | Empty outer target set and a transform ID used as a stub reply are rejected. | R2695,2703 |
| BB-12d, BB-12e | Validate rejects the run-only stub flag. Strict JSON rejects a leading BOM. | V60, W strict JSON parser cases |
| BB-12f, D-8 | The supported signal set is INT, TERM and HUP. Owned-process tests cover escalation and the second interrupt. SIGQUIT has no specified behavior. | R signal cases preceding R782 |
| C-3, C-4 | Failing second placeholder identifies the occurrence. Empty result and evaluation failure are distinguishable without including the rendered data. | R2611,2721 |
| C-6, C-7 | Invalid input names its expected type. Malformed stub JSON identifies the operand and position. | W typed inputs, R2632 |
| C-8, C-9, C-11 | Missing explicit cwd is diagnosed before target resolution. Bare names, missing files and extra operands yield distinct guidance. | V60 and workflow help/cwd case, A81 |
| C-10 | A generated array or string fails the workflow object boundary. | R1427 |
| BR-H1 | Defines require a function literal. Worker startup, termination and cancellation settle waiting requests. | W76, P7, E243 |
| BR-H2 | Only positively classified non-delivery is retryable. Recovery requires exact attempt evidence. | R577,782,1760,1817, J343 |
| BR-H3 | Serialized values and spread inputs have byte bounds before delivery, including object state. | E97, R1170 |
| BR-M1, BR-M2, BR-M3 | Final candidate controls extraction and correction. A modest prefix of 2,001 candidates preserves the final object. Raw replies and scanning are bounded. No scheduling latency guarantee. | R49,641,694 |
| BR-M4, BR-L3, BR-L4 | Generated workflows share outer limits, validate inputs and have local conversation scope. Invalid children cannot start work. | R1214,1256,1309 |
| BR-M7 | Inner loops can read outer state. Local state shadows it. | R1131 |
| BR-L2 | Crossing a small journal ceiling leaves capacity for production outcome commit to persist limit_reached and run_finished in order. | J96 |
| BR-L5 | The template scanner handles its documented subset and gives transform guidance for unsupported constructs. | W194 |
| BR-L6 | Help returns text and success. Validate and run emit structured results. The historical conjecture about a further handler failure remains unconfirmed. | V60 and workflow help/cwd case, R497 |
| BR-L8, BR-L9 | Historical code-only findings. A retired worker's late notification leaves its replacement's queued result intact. An injected append error on an open owned journal fd yields exit 1, null output and a readable prefix after child cleanup. | P7 stale-start case, R2645 |
| D-1, D-2, D-3 | Description is optional. Step counters and indexed journal/stub paths use the published wire format. | W structural cases, J372, R1937 |
| D-4 | Evaluations select referenced bindings. Workers re-register dynamic expressions after restart. | E25, P7 |
| D-5, D-6 | A safe project NAME resolves from the invocation project even with a separate execution cwd. Explicit file and stdin retain their meanings. | A81 |
| D-7 | Validation checks offline eligibility. Dispatch confirms selection with its adapter. | V offline resolver case, dispatch-io selection cases |

## Phase 2 authoring evidence

The [authoring evidence](workflow-authoring-evidence.md) records four independent V3 task passes across both families. The native start counts were 1/2/1/1 in audit Claude, audit Codex, loop Claude, loop Codex order. V1 remains 3/4 and V2 remains 2/4. The 78 accepted replies across those cohorts came from real providers. Synthetic replies from the phase 1 evaluation are counted separately. The cohorts had zero live schema corrections. The shared default of two remains an explicit decision; the measurements do not establish its optimal value.

## Independent blind evaluation

A fresh evaluator preregistered 32 cases using the packed CLI, public reference, its two examples, ordinary data and an offline scripted ACP peer. The peer matched complete prompts exactly and otherwise echoed them. It advertised no persistent session load. Four outer controller permission requests expired before the first CLI invocation. All four incidents stayed on record. The same conversation kept its original deadline and counters and executed the frozen plan once, with no replacement cases or revised expectations.

The 46 CLI invocations had zero timeouts. Review of all 19 scoped tool calls and their results found no access to product source, history or controller files and no delegation. The wrapper denied worktree operations before execution. The evaluator and controller shared an OS user, so the access evidence describes observed behavior under cooperative restrictions.

| Frozen case | Sealed outcome | Independent finding from the saved evidence |
| --- | --- | --- |
| P02 | Expectation mismatch | The engine appended the schema to the prompt, so the exact-text rule missed and the peer echoed it. Validation rejected the reply. The engine charged one correction, but loading the conversation returned `load_unsupported` before delivery. The reference did not specify the appended prompt text. |
| P03 | Expectation mismatch | The echoed prompt ended with an object. The broad object schema accepted that final candidate as specified. The intended correction path was unexercised. |
| P07 | Expectation mismatch | The opening turn completed. The next round selected the same conversation, but the peer lacked persistent LOAD support. The follow-up prompt was undelivered. |
| S02 | PASS-WITH-NOTE | The stub envelope omitted the required path map. Validation rejected its shape before reaching the unknown-step-ID check. |

The sealed case verdicts total **28 PASS, one PASS-WITH-NOTE and three expectation mismatches**. The evaluator’s prose reported 27/2/3 and 11 admissions. Independent reconciliation retained both original records and used the case verdicts, journal events and run totals for the counts. The engine admitted **12 dispatch attempts** and the synthetic peer received **10 prompts**. The two LOAD failures account for the difference. All 17 journaled runs reached terminal status (11 completed and six failed), with zero active peers at cleanup. Review found no engine defect in the three mismatches.

Blind observations included non-delivery classification, charging a correction attempt, final-object extraction, offline validation and terminal status. Most of the 55 rows rely on regression tests, source inspection or a contract decision. The intended schema-success case, delivery of a correction, a successful same-conversation follow-up and unknown stub IDs remain uncovered by the blind run. Timeout and signal handling, recovery, permissions, worktrees, watch, prune and real providers likewise rely on other evidence. The Linux SIGKILL and journal I/O tests above supply separate recovery and cleanup evidence.

## Source and consumer verification

On the accepted source commit, Linux with Node 24.19.0 and Bun 1.4.2 passed `bun run build` and `bun run check`. The complete `bun test` run yielded **947 passed, 11 skipped and zero failures**. Independent review confirmed that empty-placeholder diagnostics identify referenced skipped steps without exposing expression error text. Packet preflight also confirmed that the launcher, peer and run state used a neutral location outside the source repository.

The taube-monitor consumer check passed at `165f74f`, with **431 tests passed and zero failures**. All 114 installed candidate archive members matched the tested package byte for byte.

During source review, the packed-worker heap test failed under higher load on both the prior commit (one of three attempts) and the accepted source (three of three). At lower load it passed twice in the review checkout and four times in a clean checkout of the accepted source. The green full-suite result is specific to its recorded environment. Node 22.13 SQLite URI-lock compatibility remains tracked separately in #319.
