# Workflow phase gates

The [concept](concepts/workflow-engine.md) records the decisions for #199. The historical IDs below come from normalized excerpts of two evaluations. The original build and working-tree state are unknown. A regression checks the agreed current behavior. A fresh, independently preregistered black-box evaluation is a separate acceptance gate.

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

## Phase 2 and independent acceptance

The [authoring evidence](workflow-authoring-evidence.md) records four independent V3 task passes across both families. The native start counts were 1/2/1/1 in audit Claude, audit Codex, loop Claude, loop Codex order. V1 remains 3/4 and V2 remains 2/4. The retained default of two schema corrections has no measured optimality claim.

The independent phase 1 evaluator receives the final packed CLI, public reference with its two examples, and ordinary owned data and a local scripted peer. Freeze the evaluator's finite plan before its first experiment. Seal observations before comparing them to this index. Record unobserved, source-only and unsupported cases separately. The umbrella remains open for that evaluation and independent review.
