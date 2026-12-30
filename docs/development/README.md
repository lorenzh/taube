# Development

This folder holds the documentation for contributors. The user guides are the files directly under `docs/`.

| Need | Document |
| --- | --- |
| Find the module for a change | [Architecture](architecture.md) |
| Merge, release and publish | [Releasing](releasing.md) |
| Startup benchmark results | [Startup measurements](startup-measurements.md) |
| Drafts of planned features | [Concepts](concepts/) |
| Pull request rules | [Contributing](../../CONTRIBUTING.md) |

## Set up

Use the Bun version in `package.json` `packageManager`. Run the checks from the repository root.

```sh
bun install --frozen-lockfile
bun run build
bun run check
bun test
```

`bun run build` writes `dist/`. `bun run check` runs Biome and the TypeScript compiler. `bun test` runs the files in `test/`.

## Run a development build

Node runs the source without a build step. The spawned CLI tests start it the same way.

```sh
node --experimental-strip-types src/cli.ts --version
```

Set `LOSOFT_TAUBE_HOME` to a temporary directory so that a development run leaves your own sessions alone. To test home resolution in a dev build, run `taube --print-home` with that build on PATH. Use the exit status to check support independently of the package version.

Set `TAUBE_DEBUG=1` to stream adapter stderr live during a foreground dispatch and an auth check.

## Testing

### What a change must test

A bug fix adds a test that fails without the fix. A feature adds tests for each new command, flag and output field, including the error cases. Choose the lowest level that shows the behaviour.

| Level | Use it for | How |
| --- | --- | --- |
| Unit | Logic of one module: parsing, matching, state handling | Import the module from `src/` and call it. Example: `test/permission.test.ts`. |
| Spawned CLI | Anything a user sees: arguments, output, exit status, files in the Taube home, behaviour across processes | Spawn `src/cli.ts` under Node with a temporary home and a synthetic adapter. Example: `test/cli.test.ts`. |
| Opt-in integration | Behaviour that needs a real host CLI, tmux or Docker | See [Opt-in integration tests](#opt-in-integration-tests). CI does not run them. |

A change to a Markdown guide that a test reads must keep that test green. `test/plugins.test.ts` checks the shipped skills and guides, and `test/architecture.test.ts` checks that the [architecture overview](architecture.md) names every file of `src/`.

### Documentation drift tests

The skills, the README and the user guides describe flags, exit codes and output fields that the code defines. These tests keep them in step. They read the Markdown and compare it with the CLI.

| Test | Fails when |
| --- | --- |
| `test/commands/dispatch-options.test.ts` | A `dispatch` flag has no row, a row names an unknown flag, or the generated option table in `cli.md` differs from the rows. |
| `test/doc-flags.test.ts` | A skill, the README or a guide names a flag that the command next to it does not accept. The message names the file, line and flag. |
| `test/doc-exit-codes.test.ts` | The exit-code table of `cli.md` lacks a cause of `src/shared/exit-codes.ts` on its row. |
| `test/doc-output-fields.test.ts` | A skill or guide names a camelCase or dotted output field that the allowlist of the command in its sentence lacks. |

The option table of `cli.md` between the markers `generated:dispatch-options` comes from `src/commands/dispatch-options.ts`. Change a `dispatch` flag or its row there, run `bun run docs:generate` and commit the guide. Never edit the table by hand.

- **Flags.** In inline code or a code block, a standalone `taube` or `@losoft/taube` assigns flags to the longest help key that follows. For example, `taube sessions wait` resolves to `sessions wait` and bare `taube sessions` resolves to `sessions list`. The next mention or an unquoted shell separator ends that ownership. Arguments forwarded after `--argv` or a bare `--` are skipped. Flags without a command, including flags in prose, must exist on some Taube command or have a per-file exception in `test/fixtures/doc-flag-allowlist.ts`. Add exceptions for external tools such as `npx --yes` or for placeholders, with a reason and the real file path. Each exception must have a commandless use in that file.
- **Exit codes.** Code in `src/` takes its exit code from `exitCodes`. Add a cause there, a marker phrase for it in `test/doc-exit-codes.test.ts` and the phrase on the row of its code.
- **Output fields.** A backticked camelCase or dotted name in a sentence that names a command from `test/fixtures/output-fields.ts` must be listed for that command. A sentence that names no command uses the nearest one before it in its paragraph, and `--models` turns `surfaces` into `surfaces --models`. A `contract` entry lists paths of a type of `src/contract.ts`, and `tsc` rejects a path the type lacks. A `cli-only` entry gives the reason the contract lacks the field. Plain lowercase words such as `status` look like prose and are not checked. A command without an entry is not checked.

Behaviour that sentences describe stays under review.

### Workflow expression workers

The evaluator accepts the expression map from successful workflow validation, the ordered defines, and the run's abort signal. Call `evaluate` with the validated source, its boundary, in-scope bindings and skipped step names. Call `close` when the run finishes.

The worker checks the UTF-8 size of each serialized result before returning it. The limit is 1 MiB (1,048,576 bytes), or 8 MiB (8,388,608 bytes) for a normalized spread list. Node limits each worker's V8 old generation to 256 MiB. Startup fails if Node flags raise the effective heap above the worker budget. Total process RSS includes other allocations.

After building, run the packed worker test with the minimum and CI Node executables. Set `TAUBE_TEST_NODE` to each executable in turn and run `bun test test/workflow-worker-packed.test.ts`. The test uses Node for the worker heap-pressure check. CI runs `test/file-lock.test.ts` and the packed workflow tests on Node 22.13.0, the minimum in `engines`, so a feature that needs a newer Node fails there.

### Synthetic adapters

No test in `bun test` starts a real coding agent. A test points a target at a local ACP peer instead. It writes an `.acpxrc.json` into its temporary workspace that sets the target's `argv`, and passes that workspace with `--cwd`.

There are two kinds of peer.

- **The scenario adapter**, `src/taube-test-acp.ts`, ships with the package as `taube-test-acp`. A scenario is a JSON file with `steps`. Each step names the `prompt` it answers and exactly one of `text`, `chunks` or `error`. Optional fields are `delayMs`, `permission` and `onCancel`. Use it when replies, delays, a permission request or a cancel reaction are enough. `createTestAgent` in `src/test-acp.ts` builds the same agent in process; `test/test-acp.test.ts` connects an SDK client to it without a child process. The [CLI reference](../cli.md) describes the scenario format for users.
- **The agents in `fixtures/`** are hand-written ACP peers for behaviour that a scenario cannot express.

| Fixture | Purpose |
| --- | --- |
| `fixtures/agent.ts` | General peer for dispatch tests. It advertises models, efforts and modes. |
| `fixtures/auth-agent.ts` | Authentication outcomes for `taube auth`. |
| `fixtures/model-agent.ts` | Model lists for `taube surfaces --models`. |
| `fixtures/selection-agent.ts` | Replays adapter replies in order and records which ACP calls reached the peer. |
| `fixtures/resume-agent.ts` | Loading and resuming a native session. Its first argument selects a mode. |
| `fixtures/session-send-agent.ts` | Follow-ups to a running session. |
| `fixtures/interrupt-exit-agent.ts` | Interrupt handoffs. It holds the first prompt until a cancel. |
| `fixtures/codex-skill-list.ts` | Helper for the native plugin install test. |

Helpers that only tests use are in `test/fixtures/`: the timeout helpers, the caller environment, the offline registry, a fake `ssh` and barriers that pause a real worker.

`src/` contains no test hooks. A test that must pause a real worker preloads a barrier such as `test/fixtures/slot-barrier.cjs` instead.

Example from `test/session-interrupt-cli.test.ts`. The helper writes the scenario and configures the `codex` target to start the scenario adapter.

```ts
async function scenario(steps: TestScenario["steps"]) {
  const path = join(home, "scenario.json");
  await writeFile(path, JSON.stringify({ steps }));
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        codex: { argv: [process.execPath, testAcp, "--scenario", path] },
      },
    }),
  );
}
```

The test then describes the adapter's replies and drives the real CLI.

```ts
await scenario([
  { prompt: "work", text: "never", delayMs: 10_000 },
  { prompt: `${note}new plan`, text: "new answer" },
  { prompt: "afterwards", text: "queued answer", delayMs: 1_500 },
]);
const { running, id } = await dispatch("work");
const queued = await json(["sessions", "send", id, "--prompt", "afterwards"]);
const sent = await interrupt(id, "new plan");
expect(sent.status, sent.err).toBe(0);
```

### Rules for stable tests

- **Timeouts.** Bun's default of 5 seconds is too short for a test that spawns the CLI. Every test file that spawns processes calls `useCliTestTimeout()` from `test/fixtures/timeouts.ts` after its imports. This sets a default of 30 seconds. Wrap any other timeout or timer in `scaled(ms)`: the third argument of `test`, the second of a hook, a `timeout:` option of a spawn call and a `setTimeout` delay, including `socket.setTimeout(ms, fn)`. `test/test-timeouts.test.ts` fails on a bare number in these places and on a file that spawns with `Bun.spawn`, `Bun.spawnSync`, `Bun.$` or `child_process` without the helper; it sees direct spawns only. On a slow host, set `TAUBE_TEST_TIMEOUT_SCALE` to multiply the default and every scaled value.

  ```sh
  TAUBE_TEST_TIMEOUT_SCALE=4 bun test
  ```

- **Temporary homes.** Create a directory with `mkdtemp` under `tmpdir()`, pass it as `LOSOFT_TAUBE_HOME` to every spawned CLI, and remove it after the test. A test never reads or writes the real `~/.taube`. Tests that spawn the CLI also set `HOME` and the caller variables explicitly; use `detectedCallerEnv` or `noCaller` from `test/fixtures/caller-env.ts` so that the result does not depend on the host that runs the suite.
- **No caller environment.** A test must never inherit the caller or color variables of the process that runs the suite. The suite runs inside Claude Code, Codex or Grok as often as in a plain shell: a spawned CLI would detect that session as its caller and fail against an explicit `--caller-harness`, and Node warns on stderr when a session exports both `FORCE_COLOR` and `NO_COLOR`. The `bun test` preload `test/fixtures/clean-env.ts` (see `bunfig.toml`) deletes the variables of `test/fixtures/inherited-env.ts` once per test process, so a `{ ...process.env }` spawn environment is already clean. A test file that passes caller flags still spreads `noCaller` from `test/fixtures/caller-env.ts` after `process.env` to state that intent; `test/env-isolation.test.ts` fails on one that does not, and proves the preload against a polluted environment.
- **No network.** `test/fixtures/caller-env.ts` loads `test/fixtures/offline-registry.ts`, which sets `TAUBE_OFFLINE=1` and points `TAUBE_REGISTRY_FILE` at a local index. A test that needs an HTTP server starts one on `127.0.0.1`. Where the sandbox denies listening there, the registry tests that need a loopback server are skipped and the reason is printed; use `loopbackListenDenied()` for a new test of this kind.
- **Wait for a condition.** To observe a running session, poll its record or journal until a deadline, as `waitFor` in `test/session-interrupt-cli.test.ts` does.
- **Clean up processes.** Kill every child that still runs when the test ends, and give each spawned CLI its own timeout and `killSignal`.

### Plugin tests

`bun test` only runs `test/`. The tests in `plugins/taube/tests/` use Claude Code's `claude-code/testing` runtime. CI runs them with the pinned Claude Code release in the step after `bun test`; they need no credentials. To run them locally, install Claude Code and keep the manual command.

```sh
claude plugin validate plugins/taube
claude plugin test plugins/taube
```

Run both when a change touches `plugins/taube/.claude-plugin/` or `plugins/taube/tests/`.

`test/test-roots.test.ts` fails on any `*.test.ts` or `*.test.tsx` file outside `test/` unless its allowlist names the file with a reason. `plugins/taube/tests/permissions.test.ts` is on it with the reason "run by the CI step `claude plugin test`". Move a new test into `test/`, or add it to the allowlist with the step that runs it.

`tsc` checks `plugins/taube/tests/` and `plugins/taube/.claude-plugin/**/*.ts` (including `register.ts`) against `types/claude-code.d.ts`. That file declares `claude-code` and `claude-code/testing` loosely, with `any` for the host's payloads, because the real types come with Claude Code at run time. A type error there points at the plugin code; a drift from the real host API shows only in `claude plugin validate` and `claude plugin test`.

### Opt-in integration tests

To run installation checks for Codex, Claude Code, and Grok Build, put `codex`, `claude`, and `grok` on your `PATH`. The tests use isolated configuration directories and do not send model prompts. Run them when a change touches a plugin manifest, a skill or the installer.

```sh
TAUBE_TEST_NATIVE_PLUGINS=1 bun test test/plugins.test.ts
```

To exercise the Claude Code permission pane against the synthetic ACP adapter, install Claude Code and tmux and run the terminal test on Linux. It uses a temporary host configuration, a private tmux socket, and a loopback model URL. The fixture emits structured ACP requests for a synthetic push and PR creation. The tests compare the option IDs received by the worker under manual and Auto policies. The same push rule grants once in the calling directory and refuses in a linked worktree of the same fixture repository. Neither command executes.

```sh
TAUBE_TEST_CLAUDE_TUI=1 bun test test/detach.test.ts -t 'Claude terminal forwards'
```

The check for remote hosts needs Docker. See the [remote host release check](releasing.md#remote-host-release-check).

## Conventions

`bun run check` enforces the first group. Reviews enforce the rest.

Checked by Biome and TypeScript:

- Biome formats and lints `src/`, `test/`, `fixtures/`, `scripts/`, `.github/scripts/`, the plugin tests and the JSON files at the root. Indent with spaces.
- No function has a cognitive complexity above 15, also in tests and scripts. Split such a function into smaller ones; do not suppress the rule or raise the limit.
- TypeScript runs in `strict` mode.
- Use only syntax that Node can strip (`erasableSyntaxOnly`): no `enum`, no `namespace`, no constructor parameter properties. The tests run `src/cli.ts` under Node without a build.

Checked in review:

- Follow the [code structure rules](code-structure.md): folders and their imports, module and function size, logic apart from output, reuse through `src/shared/`, and comments on what the code cannot say. File names are lower case with hyphens. A test file is `test/<name>.test.ts`, or `test/<folder>/<name>.test.ts` for a module in a folder.
- Import local modules with their `.ts` extension and Node built-ins with the `node:` prefix. Import JSON with `with { type: "json" }`. Use named exports.
- `src/` uses Node APIs only, no Bun APIs. The published bin runs under Node (`engines` in `package.json`). Tests and scripts may use Bun.
- The ACP SDK and JSONata are exact runtime dependencies. Pin development dependencies to exact versions too.
- Keep the startup paths free of heavy modules. See [Constraints](architecture.md#constraints).
- A command function returns its exit status. Throw an `Error` for a failure; `cli.ts` prints it as `taube: MESSAGE` on stderr and exits with 1. Do not call `process.exit`.
- Session data in the Taube home is private. Create its directories with mode `0o700` and its files with `0o600`. Replace a JSON record by writing a temporary file and renaming it (`publishJson` in `src/sessions.ts`).
- Name every new file of `src/` in the [architecture overview](architecture.md).
- Do not edit versions, plugin versions or `CHANGELOG.md`, and do not push to `release/next`. See [Releasing](releasing.md#release-pull-request).

## Documentation

Edit the CLI, installation, discovery, and session follow-up guides in `plugins/taube/skills/taube-docs/references/`. The standalone installer copies that directory with the skill. Each guide has a symlink of the same name in `docs/`; add one with every new guide. Development documents belong in this folder and are not shipped with the skill.

## Measuring CLI startup

Run `bun scripts/measure-startup.ts dist/cli.js` before and after a startup change. The optional path can point to an installed package's bin. The script prints the host model, architecture, Node version and entry path, then times a fresh Node process for `--version`, `--print-home` and `sessions list`. It creates temporary homes with 0 and 100 completed sessions and reports the first invocation and the median of seven subsequent invocations. The OS page cache is left in place, so the first run does not measure a cold boot.

The [startup measurements](startup-measurements.md) hold the results of the last startup change. The [architecture overview](architecture.md#constraints) names the modules that must stay off the startup paths.

## Update the bundled registry

Run `bun run registry:snapshot` to download the registry and its pinned npm bin maps together. Include both `src/registry-snapshot.json` and `src/npm-bins.json` in the change. `bun run build` embeds the checked-in data and overlay and works offline.

[Taube README](../../README.md) · [Installation](../installation.md) · [CLI reference](../cli.md)
