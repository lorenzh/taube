---
name: taube-workflow
description: Author and run Taube JSON workflows. Use when several dispatches depend on earlier results, items need parallel verification, or a review and fix cycle needs a bounded loop.
---

# Author a workflow

Use [taube-orchestrating](../taube-orchestrating/SKILL.md) for manually coordinated jobs and [taube-dispatch](../taube-dispatch/SKILL.md) for a single agent run. Use [taube-docs](../taube-docs/SKILL.md) for the bundled CLI and permissions references.

Read the [workflow reference](../taube-docs/references/workflow.md). Choose inputs, an observable output, installed targets and the smallest grants the task needs. Use an absolute workflow filename when authoring outside the execution directory. Bound loops, spreads and dispatch attempts, including schema corrections.

1. Run `taube workflow validate FILE --cwd DIR` with the inputs and grants intended for execution. Resolve each reported problem.
2. Run `taube workflow run FILE --cwd DIR --stub REPLIES.json`. Check the output, including empty inputs, joins and loop termination where applicable.
3. Run the same command with the authorized grants and without the stub. Inspect the result and use the run ID for the journal or step values.

Stub execution checks control flow with zero dispatches and skips launcher-mode checks. Standalone validation checks the default edits-off mode and any stricter read-only steps. Installed Grok Build lacks a trusted edits-off mapping. Use a managed or registry-installed Claude or Codex adapter for read-only steps. Dynamic children can force read-only access for any target in the outer allowlist.

For an implementation-to-review handoff, use an isolated checkout of the exact commit as the run's execution directory or supply minimal numbered source excerpts from the pin. Pass check results for that full commit. Set `readOnly: true` and ask Claude to inspect with native Read, Glob and Grep only. Codex can use sandboxed read commands. Keep the same constraints on follow-ups and ask the reviewer to name missing evidence. A successful implementation can still be awaiting review if the run ends before a verdict. See the [pinned review example and verification steps](../taube-docs/references/workflow.md#pinned-review).

## Discover and configure workflows

From a repository root, create a personal workflow and a project workflow, then inspect and run them.

```sh
personal="$(taube --print-home)/workflows"
mkdir -p "$personal" .taube/workflows
printf '%s\n' '{"version":1,"description":"Personal answer","steps":{"answer":{"transform":"42"}}}' > "$personal/return-answer.json"
printf '%s\n' '{"version":1,"name":"double-number","description":"Double a number","inputs":{"n":"number"},"steps":{"twice":{"transform":"$inputs.n * 2"}}}' > .taube/workflows/double-number.json
taube workflow list
taube workflow show double-number --json
taube workflow validate double-number --input n=21
taube workflow run return-answer
taube workflow run double-number --input n=21
```

Use lowercase ASCII words separated by single hyphens for new workflow names. Step IDs and expression identifiers follow their existing rules. Short names search the invocation project before the effective Taube home. Outside Git the invocation directory acts as the project. Check shadowed sources with `taube workflow show NAME`. Use `taube workflow run './flows/my-task.json'` for filenames outside the short-name grammar. An explicit `name` must match the filename without `.json`. Existing names with underscores still work. To rename a workflow, rename the file, update its optional `name` field if present, and update callers that use its old short name or path.

With Taube 0.9.0+, pin agent, model or effort with a literal, or reference a matching top-level setting. For example, declare `"settings":{"review.effort":{"type":"effort","default":"medium"}}` and set the prompt’s `"effort":{"$setting":"review.effort"}`. Use `"required":true` in place of a default to require a value. Pass `--set review.effort=high` to both validate and run. Keep `--input` for workflow data. Inspect unverified selections against the effective adapter’s advertised IDs. Continuation restores saved settings.
