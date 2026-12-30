# Code structure

These rules keep modules small, keep logic apart from input and output, and make code easy to find and reuse. New code follows them from the start. Code written before them moves over step by step (see [Existing code](#existing-code)).

`bun run check` checks most rules with Biome (`biome.json` and the plugins in `biome-plugins/`). Review checks the rest. Each rule below says which.

## Folders

Files that run on their own or form the public API stay directly in `src/`: the build entries `cli.ts`, `contract.ts`, `test-acp.ts`, `taube-test-acp.ts`, `workflow-worker.ts` and `workflow-evaluator.ts`. Every new module goes into one of these folders:

| Folder | Owns | May import from |
| --- | --- | --- |
| `shared/` | Building blocks without Taube knowledge: errors, file writes, processes, text. | nothing else |
| `config/` | Configuration, dispatch defaults and caller identity. | `shared/` |
| `targets/` | Targets, the registry, adapters and their installation. | `shared/`, `config/` |
| `worktrees/` | Git worktrees, their changes and their pruning. | `shared/`, `config/` |
| `sessions/` | Session records, queue, leases, turns, journals and channels. | `shared/`, `config/`, `targets/`, `worktrees/` |
| `dispatch/` | The runner: starting an adapter, ACP, permissions and interrupts. | the folders above |
| `remote/` | Remote hosts, SSH and placement. | the folders above |
| `workflow/` | Workflow validation and the workflow engine. | `shared/`, `config/`, `targets/`, `sessions/`, `dispatch/` |
| `commands/` | Command modules: parse arguments, call the folders above, print the result. | every folder |

- A module may always import from its own folder, `contract.ts` and the files still directly in `src/`, but not from the build entries other than `contract.ts`. *Biome: `noRestrictedImports`, one override per folder.*
- A new module goes into a folder, not directly into `src/`. Its test is `test/<folder>/<name>.test.ts`. *Review.*
- A new folder needs a row here, an override in `biome.json` and a section in the [architecture overview](architecture.md). *Review.*

## Small modules

- A file has at most 500 lines and a function at most 80, blank lines not counted. *Biome: `noExcessiveLinesPerFile`, `noExcessiveLinesPerFunction`.*
- A function has a cognitive complexity of 15 or less and at most 4 parameters. Pass an options object instead of a fifth parameter. *Biome: `noExcessiveCognitiveComplexity`, `useMaxParams`.*
- No nested ternaries, no reassigned parameters, no import cycles, no barrel files. *Biome: `noNestedTernary`, `noParameterAssign`, `noImportCycles`, `noBarrelFile`.*
- A module owns one concern. If its row in the architecture overview needs a list of unrelated jobs, split it. *Review.*
- A stateful part (a `create…` function or a closure) holds its state and the wiring, nothing else. A helper that does not need that state is a top-level function, exported and tested on its own. *Review.*

## Trace a behavior

- In review, pick one observable behavior and follow it from the entry point to the decision, the source of truth for state or results, and the output. Name the module that owns each part. *Review.*
- When splitting a module, name the responsibility or invariant that will have one home after the split. Avoid adding a wrapper that only forwards a call unless it marks a real boundary, adapts a contract, or preserves lazy startup. *Review.*
- If a change moves ownership or changes the path across modules, update the affected trace in the [architecture overview](architecture.md#where-do-i-change-it) in the same pull request. *Review.*

## Logic, input and output

- Logic modules take data and return data. They do not print, read `process.argv` or exit.
- Only command modules write to the terminal: `cli.ts`, `taube-test-acp.ts`, the files `*-cli.ts` and `commands/`. *Biome: `noConsole`, plugin `no-terminal-write`.*
- Keep file, process and network access at the edge. The function that decides gets the data as arguments; a thin function around it reads and writes. Then the decision is testable without a Taube home or a child process. *Review.*

## Reuse

- Look in `shared/` before you write a helper; the [architecture overview](architecture.md#shared-building-blocks) lists what is there. *Review.*
- When a second module needs a helper, move it to `shared/` with a test instead of copying it. *Review.*
- Get the message of a caught value with `errorMessage` from `shared/errors.ts`, also for a plain object with a `message`. *Biome: plugin `no-inline-error-message`.*
- Narrow an `unknown` to a record with `isRecord` from `shared/record.ts`; do not write a local guard. *Review.*

## Comments

Biome has no rule for missing comments, so review checks these. No lint rule or test requires a comment on every export, and no file is exempt.

- A new module starts with one or two sentences on what it owns.
- Comment what the code cannot say: a constraint, an order that matters, a timing or security reason, a workaround with its issue number. Put it directly above the code it concerns, exported or not.
- An export whose name and signature say everything needs no comment.
- Do not restate the code. A comment that repeats the next line is noise.

## Existing code

The last overrides in `biome.json` turn single rules off for files written before these rules, and `biome-plugins` entries exclude such files with `!` globs. These lists only shrink:

- Never add a file to them. New code that breaks a rule is changed, not excepted. *Test: `test/biome-exceptions.test.ts`.*
- When a change makes a listed file pass a rule, remove the file from that list in the same pull request, and remove its line from the baseline `test/fixtures/biome-exceptions.txt` (one line `rule<TAB>path`, sorted bytewise). Biome does not report a stale entry, so run `bun run check` after removing it.
- When a feature touches a listed file, do not make it worse. Prefer to move the touched part into a module in a folder.

`test/biome-exceptions.test.ts` compares the legacy entries of `biome.json` with the baseline: every `off` override and every `!` path of a plugin. It fails on an entry the baseline lacks, on a baseline line without an entry, and on a baseline path that no longer exists. Exceptions by design (the command modules for `noConsole` and `no-terminal-write`, `src/shared/` for `no-inline-error-message`) are listed in the test, not in the baseline.

The cleanup itself, file by file, is tracked in GitHub issues.
