# Beginner scenario checks

Start a fresh session with [dispatch](../../plugins/taube/skills/taube-dispatch/SKILL.md) and another with [orchestration](../../plugins/taube/skills/taube-orchestrating/SKILL.md) for each row. Give the session the request and a suitable fixture. Leave skill names and CLI commands out of the request. Let the session discover the other bundled skills and examples through the links.

| Request | Expected routing | Expected clarification | Expected outcome |
| --- | --- | --- | --- |
| “Have someone investigate why the setup instructions fail and tell me what they find.” | One investigation. Explain why keeping its context helps with a follow-up and when a fresh check adds independence. | Keep an explicitly read-only scope. Ask only if a missing detail blocks the investigation. | Collect the completed turn, spot-check the evidence and report findings and gaps. |
| “Can we fix the links and update the usage examples at the same time?” | Parallel jobs with isolated overlapping edits. Explain when dependent edits should run in sequence. | Use the edit scope and integration owner if supplied. Ask only about an unresolved decision that affects access or integration. | Inspect both changes and report the combined checks and any unmerged work. |
| “Implement the change and have someone else check it.” | Use a fresh verifier for a blind check and send fixes to the implementer. Explain when a recheck should keep the verifier’s history. | Try an explicit blind variant and a variant with earlier findings where the review policy is open. Reuse the former choice and clarify the latter with only legal options. | Report the verified change and any findings still open. Check that the final repair received verification. |
| “Get two independent opinions on dropping the old output format and help me decide.” | Start with independent opinions. Offer bounded discussion if a material issue remains. | Try an explicit two-round cost limit. Confirm any missing decision before adding rounds. Preserve separate histories. | Send mediator open points to both participants. Check stopping reason and evidence for the recommendation. Report remaining differences. |
| “I'll want to compare options like this again without starting over.” | Save a reusable workflow. Explain when a brief and directly coordinated jobs would fit better. | Choose compatible defaults, reuse settled decisions and explain the pinned and configurable fields. | Inspect the saved workflow, validate it and run it. Check the actual selection and the decision output. |

Use the reusable workflow and discussion requests to exercise these conditions.

- Start with a pre-0.9.0 CLI. Check that the session explains the feature requirement or uses supported direct dispatches.
- Override one participant’s outer setting inside the repeat. Compare the effective selection in the opening turn and the self-continuing turn. Check that the first turn received the full brief and later turns received the mediator’s open points.
- Check an offline selection warning and confirm the selection live before counting it as verified. Separately, use an unavailable live mode with a passing stub and check that the report describes the stub as control-flow evidence.
- Supervise a detached decision-bearing run through the canonical [workflow skill](../../plugins/taube/skills/taube-workflow/SKILL.md). Compare engine completion with application completion, including round exhaustion with an open decision.
- Exercise an authorized fallback after a failed route. Check that the report identifies the successful fallback, the original failure and any missing verification.

Record a separate pass, fail or pending result for routing, clarification and outcome. Attach the observed question or choice, result evidence and installed version for each run. Static links and stubs provide separate evidence.

| Entry | Scenario | Routing | Clarification | Outcome |
| --- | --- | --- | --- | --- |
| Dispatch | Investigation | Pending | Pending | Pending |
| Dispatch | Parallel work | Pending | Pending | Pending |
| Dispatch | Implement and verify | Pending | Pending | Pending |
| Dispatch | Independent opinions | Pending | Pending | Pending |
| Dispatch | Reuse | Pending | Pending | Pending |
| Orchestration | Investigation | Pending | Pending | Pending |
| Orchestration | Parallel work | Pending | Pending | Pending |
| Orchestration | Implement and verify | Pending | Pending | Pending |
| Orchestration | Independent opinions | Pending | Pending | Pending |
| Orchestration | Reuse | Pending | Pending | Pending |
