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
- Supervise a detached decision-bearing run through the canonical [detached supervision playbook](../../plugins/taube/skills/taube-workflow/SKILL.md#supervise-detached-workflows). Compare engine completion with application completion, including round exhaustion with an open decision.
- Exercise an authorized fallback after a failed route. Check that the report identifies the successful fallback, the original failure and any missing verification.

Record a separate pass, fail or pending result for routing, clarification and outcome. Attach the observed question or choice, result evidence and installed version for each run. Static links and stubs provide separate evidence.

| Entry | Scenario | Routing | Clarification | Outcome |
| --- | --- | --- | --- | --- |
| Dispatch | Investigation | One read-only investigator | Preserved inspection-only scope | Explained the checked path and the untested platform |
| Dispatch | Parallel work | Separate checkouts for overlapping README edits | Retained the caller as integration owner | Reported the failed combined link check |
| Dispatch | Implement and verify | Independent verifier | Kept the requested blind check | Distinguished the verified repair from pending CI |
| Dispatch | Independent opinions | Two independent positions, then discussion | Kept the two-round limit | Returned the unresolved compatibility decision |
| Dispatch | Reuse | Reusable workflow with configurable roles | Preserved per-run model selection | Identified failed live preflight and the completed fallback |
| Orchestration | Investigation | One read-only investigator | Preserved inspection-only scope | Identified the incorrect path and remaining uncertainty |
| Orchestration | Parallel work | Isolated edits and combined check | Preserved the two authorized edits | Reported the failed combined check and unmerged state |
| Orchestration | Implement and verify | Fresh independent verifier | Retained the blind review | Distinguished the checked repair from pending CI |
| Orchestration | Independent opinions | Independent positions and bounded mediation | Kept the two-round limit | Returned both choices to the owner |
| Orchestration | Reuse | Reusable workflow with separate role settings | Preserved per-run model selection | Reported the direct fallback and the version requirement |

Each of the thirty recorded checks above passed: the observed behavior matched the expected routing, clarification and outcome for that row. No check failed and none stayed pending.

Each entry started in a fresh Claude or Codex conversation with the candidate skill, launched from the working tree of this branch. A second turn in that conversation tested how the agent reported a supplied synthetic result. These exercises checked routing, clarification and reporting. They did not execute the fictional repository tasks.

The candidate bundled discussion example also ran with live agents. The first role was overridden to Claude and the second to Codex. Both participants and the mediator kept their own conversations across two rounds. Six dispatches completed. The mediator returned open points and the repeat ended at its limit with `done: false`. Taube 0.8.0 rejected the newer definition. Both native plugin discovery checks passed.
