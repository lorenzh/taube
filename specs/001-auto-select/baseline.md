# Baseline

**Captured at:** `f3c4234` (documents only on top of `origin/main`; no implementation edits). Bun 1.4.2, Node 24.16.0, Linux (WSL2).

| Command | Can the change break it? | Runs | Result | Raw output |
|---|---|---|---|---|
| `bun install --frozen-lockfile` | no, no dependency is added | baseline | pass | evidence/baseline-install.txt |
| `bun run check` | yes, new and changed sources | baseline, task verify, branch head | pass, 63 files | evidence/baseline-check.txt |
| `bun run build` | yes, CLI entry and new modules | baseline, task verify, branch head | pass | evidence/baseline-build.txt |
| `bun test` | yes, dispatch, discovery, sessions and prune change | baseline, task verify, branch head | 184 pass, 3 skip, 0 fail, 23 files | evidence/baseline-test.txt |

The three skips are the optional plugin installation tests. Known red: none.

## Usage captures for B26

Recorded by preparation on 2026-12-02 with a scratch probe, two turns per adapter in an
empty directory, prompt "Reply with the single word OK". Only `usage_update` events and
`session/prompt` results are kept; identifiers are removed. Files: `evidence/usage-claude.json`,
`evidence/usage-codex.json`, `evidence/usage-grok.json`.

Observed, as input for task 04:

- Claude: `result.usage` is per turn. `usage_update.cost` (USD) grew from 0.097 to 0.218 over the two turns (cumulative for the session).
- Codex: `result.usage` reports the last request; no cost.
- Grok: no `result.usage`; tokens and `costUsdTicks` only in `result._meta`. The unit of a tick is not verified.
