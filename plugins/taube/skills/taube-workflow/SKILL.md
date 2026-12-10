---
name: taube-workflow
description: Author and run Taube JSON workflows. Use when several dispatches depend on earlier results, items need parallel verification, or a review and fix cycle needs a bounded loop.
---

# Author a workflow

Read the [workflow reference](../taube-docs/references/workflow.md). Choose inputs, an observable output, installed targets and the smallest grants the task needs. Use an absolute workflow filename when authoring outside the execution directory. Bound loops, spreads and dispatch attempts, including schema corrections.

1. Run `taube workflow validate FILE --cwd DIR` with the inputs and grants intended for execution. Resolve each reported problem.
2. Run `taube workflow run FILE --cwd DIR --stub REPLIES.json`. Check the output, including empty inputs, joins and loop termination where applicable.
3. Run the same command with the authorized grants and without the stub. Inspect the result and use the run ID for the journal or step values.
