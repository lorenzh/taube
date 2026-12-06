<p align="center">
  <img src="https://raw.githubusercontent.com/lorenzh/taube/main/docs/logo.svg" alt="Taube dove logo" width="128">
</p>

# Taube

[![npm](https://img.shields.io/npm/v/@losoft/taube)](https://www.npmjs.com/package/@losoft/taube)
[![CI](https://github.com/lorenzh/taube/actions/workflows/ci.yml/badge.svg)](https://github.com/lorenzh/taube/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/lorenzh/taube)](LICENSE)

Taube lets Codex CLI, Claude Code, and Grok Build hand tasks to each other from the terminal. You stay in the original conversation and get the other agent's answer there.

Taube connects directly to target adapters through the Agent Client Protocol (ACP). A new dispatch starts a fresh target session. A follow-up with `--session` or `--alias` continues an existing conversation. Codex, Claude Code, and Grok Build share three skills. You can also install them individually with `npx skills add lorenzh/taube --skill NAME`.

| Skill | When to use it |
| --- | --- |
| `taube-dispatch` | Discover targets and send a task to an agent. |
| `taube-collect` | Get finished results from this dispatcher or wait for the next job to finish. |
| `taube-docs` | Look up commands, flags, and follow-ups offline. |

## Try it

You need Node.js 22.13 or later and npm. Sign in to each target agent you plan to use. In scripts, `npx --yes` skips the npm install prompt.

```sh
npx --yes @losoft/taube surfaces
npx --yes @losoft/taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

`surfaces` lists the available targets. A foreground dispatch streams the assistant’s answer to standard output. If Taube cannot detect your caller, see [how to supply a caller identity](plugins/taube/skills/taube-docs/references/cli.md#identify-the-calling-conversation).

Run `taube auth check <target>` for any target Taube can dispatch to, for example `taube auth check claude`. The check uses ACP without sending a prompt and has a 30-second ACP probe deadline after launcher resolution. It exits 1 if authentication is required. If the adapter opens a session but login remains unverified, it reports `authenticated: null`, prints a note on stderr and exits 0.

## Add an ACP target

Starting in 0.4.0, `taube surfaces` uses compact output. Use `taube surfaces --full` if your scripts read `targets[].registry`. The compact output includes each target's `name` and its `registryId` when available.

Run `taube surfaces` to discover local adapters. Taube checks PATH, then `~/.<bin>/bin/<bin>`, `~/.local/bin/<bin>` and any absolute or home-relative paths in the registry entry's `x-taube.paths` array. The standard user-directory candidates use `.exe` on Windows. Listing inspects files without starting candidates. For example, an installed OpenCode can be probed directly with `taube surfaces opencode --models`.

Taube can list an adapter when it finds the command the adapter needs. For example, `pi` on PATH can make `pi-acp` appear with `detectedFrom.command: "pi"`. An Amp entry found through `amp` can include the hint `taube install amp-acp binary`. See [Surface discovery](plugins/taube/skills/taube-docs/references/discovery-notes.md#registry-and-installation) for shared executables and retired entries.

Each local surface reports `availability` and, when known, `registryVersion` and `installedVersion`. With `installed`, Taube selected a local launcher. An explicit worktree override can name a missing executable. Check `modelError` after a model probe. Resolution errors happen before dispatch registers a session. A launcher that resolves and then fails to spawn can leave a failed record.

The other availability values are `npx` or `uvx` when the required runner is on PATH, `install-required` when a local install or runner is needed, and `unsupported-platform` when the entry has no distribution for the host. `launcher.verified` is false for off-PATH discoveries and standalone executables matched to an npm bin name. If a PATH candidate fails ACP initialization, Taube reports its path and the launcher override settings.

If an adapter receipt is malformed, `surfaces` and `surfaces --models` still list the targets and exit successfully. The affected entry has `launcher.source` set to `"unavailable"` and a `configError` describing the receipt problem.

Run `taube surfaces --registry` to browse the full stable ACP Registry. Run `taube registry add opencode` to pin its current catalog entry in `registry.json` for offline use. For a local adapter, run `taube registry add lab --argv /path/to/adapter --stdio`. The words after `--argv` are passed literally. `taube adapters add` is an alias for `taube registry add`. Use `taube registry remove <id>` to remove a user overlay entry.

For binary-only agents, install the executable explicitly, for example with `taube install opencode binary`. For npm distributions, including the registry entries for `codex` and `claude`, the first dispatch, auth check or model probe installs the pinned package if Taube finds no local launcher. On Linux and macOS Taube uses npm to install into `~/.taube/adapters/<id>/<version>`, then runs the npm bin directly. Plain `surfaces` lists availability without installing. Windows launches through npx. Python distributions use `uvx` from the uv installation on PATH.

An active install receipt keeps its version across catalog refreshes and overlay edits. When `surfaces` reports an `updateAvailable`, refresh any user pin with `taube registry add <id>` and run the corresponding `taube install` command to update the active executable. Follow-ups use the launcher recorded when the session started. Records without a launcher use the current target resolution.

Registry listings and commands that select an entry refresh the local registry cache after one hour. On refresh failure, Taube reuses any stale cache and waits five minutes before trying again. `taube surfaces --registry` includes the refresh warning and any recognized fetch error code. Dispatch and session follow-ups use cached entries at any age and fill missing IDs from the bundled snapshot. These lookups work offline.

Listing uses the published npm manifest to identify each exact package version's default executable. It fetches missing bin maps with a short deadline and caches successful results indefinitely in `cache/npm-bins.json` under the Taube home. Dispatch uses the bundled and cached bin maps for pinned npm distributions. A local npm manifest can verify ownership and provide the installed version. When an exact map is missing, Taube can verify an npm install using its local manifest and uses the newest known bin map for standalone discovery.

To update the bundled registry, run `bun run registry:snapshot` and include both `src/registry-snapshot.json` and `src/npm-bins.json` in the change. The script downloads the registry and its pinned npm bin maps together. `bun run build` embeds the checked-in data and overlay and works offline.

| Alias | Registry ID |
| --- | --- |
| `codex` | `codex-acp` |
| `claude` | `claude-acp` |
| `grok` | `grok-build` |
| `copilot` | `github-copilot-cli` |
| `droid` | `factory-droid` |
| `qwen` | `qwen-code` |
| `amp` | `amp-acp` |
| `mistral` | `mistral-vibe` |

Dispatch accepts an alias or a registry ID. Target IDs match `^[a-z0-9][a-z0-9_-]*$`. Taube tries an exact full user overlay entry with `x-taube.argv`, then an exact `config.json` agent, then a registry alias, then a registry ID.

Save user overrides in `registry.json` under `taube --print-home`, normally `~/.taube`. The file is an array of entries keyed by `id`. A partial entry patches an existing registry agent. A full entry adds an agent and must follow the ACP agent schema, including `id`, `name`, `version`, `description`, `distribution` and the schema’s license requirements. User fields override bundled fields, which override the official entry. Partial patches merge objects by field and replace arrays. A full pin supplies its own distribution. Local entries created with `--argv` use an empty distribution and supply their launcher through `x-taube.argv`. Taube-specific fields go under `x-taube`.

```json
[
  { "id": "codex-acp", "x-taube": { "profiles": ["codex-work", "codex"] } },
  {
    "id": "private-acp",
    "name": "Private ACP",
    "version": "1.0.0",
    "description": "Internal ACP adapter",
    "license_url": "https://example.com/license",
    "distribution": { "npx": { "package": "@example/private-acp@1.0.0" } },
    "x-taube": {
      "aliases": ["private"],
      "argv": ["/absolute/path/to/private-acp", "--stdio"]
    }
  }
]
```

Use a literal argument array for `x-taube.argv`. Its first entry must be an absolute executable path or a command on `PATH`. The short names `codex`, `claude` and `grok` are registry aliases. An overlay entry ID cannot match an alias. An exact `config.json` agent ID can shadow an alias. A configured `argv` takes precedence over worktree launcher profiles. Taube reserves `codex`, `claude`, `grok` and `grok-build` in user launcher settings. Invalid overlay entries with a valid ID show a `configError` in `taube surfaces`. If an overlay entry tries to use a reserved alias such as `codex`, the working surface shows the diagnostic in `overlayError`. File-level errors and entries without a usable ID appear in `registryWarning`.

On the first registry add or remove, Taube copies eligible `config.json` launchers into the user overlay. Existing overlay entries take precedence. Legacy launchers whose IDs collide with an alias remain readable from `config.json`. Taube keeps that file and existing `adapters/<id>/active.json` receipts in place for older releases. Removing a migrated overlay entry exposes its original config entry as a fallback.

For registry agents, Taube checks `.acpxrc.json` in the dispatch working directory. It tries the typed ID first, followed by each `x-taube.profiles` key in order and the registry ID. The first matching `agents` entry supplies the launcher. Without an override, Taube checks the install receipt, PATH, and off-PATH user directories before using the registry distribution.

## Test with a local ACP adapter

`@losoft/taube` installs the `taube-test-acp` bin. It reads ACP from stdin, writes ACP to stdout, and sends diagnostics to stderr. It uses no model, credentials, or network.

```sh
taube registry add local-echo --argv "$(command -v taube-test-acp)"
taube dispatch local-echo --prompt 'Hello'
```

By default, the reply is `test-acp: Hello`. The adapter joins prompt text blocks with newlines and ignores other blocks.

Save a scenario as a local JSON file and pass its path with `--scenario`.

```json
{
  "steps": [
    { "prompt": "Hello", "text": "Hi" },
    { "prompt": "Stream", "chunks": ["one", " two"], "delayMs": 50 },
    { "prompt": "Fail", "error": { "code": -32099, "message": "Scripted failure" } }
  ]
}
```

```sh
taube registry add local-script --argv "$(command -v taube-test-acp)" --scenario "$PWD/scenario.json"
taube dispatch local-script --prompt 'Hello'
```

Each ACP session starts at the first step. Each step matches the full prompt text. A mismatch or an extra prompt returns an ACP invalid-parameters error and leaves the step index unchanged. Each step uses one of `text`, `chunks`, or `error`. Text and chunks end the turn normally. The optional integer `delayMs` waits 0 to 10,000 milliseconds before the reply or error. Cancellation ends an active turn and consumes its matched step.

Unknown properties in the scenario, a step, or a step's `error` object are rejected.

Sessions live in memory. Each new Taube dispatch starts a fresh session. Use an ACP client to send several prompts to the same session.

For an in-process ACP test, import `createTestAgent` from `@losoft/taube/test-acp`. Pass a scenario to the factory or omit it for echo. The factory returns an SDK agent for one connection. Call `.connect(...)` to start it.

## Coordinate agents

Use the same dispatcher ID for jobs that belong together. Run these commands from a conversation Taube can detect. With the CLI installed, start two sessions and wait for their results:

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt 'Summarize the changes.'
taube dispatch claude --detach --request-id review --prompt 'Review the changes for regressions.'
taube sessions wait --request-id implementation --request-id review --include-result
```

Use `taube sessions turns --alias NAME` to read an alias dispatch. The
`wait`, `watch`, `send`, and `stop` subcommands also accept `--alias NAME`
and select the latest linked run in the calling conversation and project.

For failed or interrupted runs, use `sessions wait`, `sessions list`, or `sessions watch` to read the session record’s `error` when present. Follow-ups on a running session use the adapter’s current model and effort, including changes made in the conversation.

Open [Taube Monitor](https://github.com/lorenzh/taube-monitor) to follow sessions and inspect their conversations in a terminal.

## Follow up or stop a session

Send another prompt to an existing conversation with `taube dispatch --session ID` or `taube dispatch --alias NAME`. An alias is scoped to the calling conversation and project. Supply a target when the alias is new. A running conversation returns a queue receipt. A finished run loads its ACP conversation for the new prompt. Follow-ups to an existing conversation cannot use launch options such as `--detach`, `--cwd`, `--model`, `--effort`, `--accept-edits` or `--request-id`. `--permission-mode` overrides the inherited mode when the follow-up starts a new run.

Stop a running dispatch with `taube sessions stop ID` or `taube sessions stop --request-id NAME`. An accepted stop prints a stopping receipt. The interrupted foreground dispatch exits 130 and keeps its partial output.

On Linux, when a dispatch finishes or stops, Taube also terminates background processes that keep its run marker, including shells in a separate process group. This requires readable process environments in `/proc`. On other platforms, or when the marker is removed or inaccessible, a detached shell can outlive the dispatch. To stop it, verify the PID against the command and working directory, then use `kill PID` on Unix or `Stop-Process -Id PID` in PowerShell.

See [Send a prompt to an existing conversation](plugins/taube/skills/taube-docs/references/cli.md#send-a-prompt-to-an-existing-conversation) and the stop notes in [Coordinate parallel dispatches](plugins/taube/skills/taube-docs/references/cli.md#coordinate-parallel-dispatches).

## Store and remove session data

Taube keeps session records, authentication results, and recorded conversations in its home directory, `~/.taube` by default. Set `LOSOFT_TAUBE_HOME` to move it. Run `taube --print-home` to check the resolved path. See [Choose the dispatcher](plugins/taube/skills/taube-docs/references/cli.md#choose-the-dispatcher) for relative paths and the notes on follow-up commands.

Remove old data with `taube sessions prune --dispatcher review --older-than 30d`. The command previews the finished sessions of that dispatcher it would remove. Add `--apply` to delete their records and recorded conversations. Without `--dispatcher ID` or `--all`, prune uses the caller’s dispatcher and fails when Taube cannot identify one. See [Prune old local sessions](plugins/taube/skills/taube-docs/references/cli.md#prune-old-local-sessions) for the sessions it skips.

## Review a delegated permission in Claude Code

In the Claude Code terminal, start an authorized job with `taube dispatch TARGET --detach --permission-mode caller --prompt "…"`. Enter `/taube-permissions SESSION_ID` with the ID from the registration receipt. If dispatch used a custom dispatcher, type its ID after the session ID. Both commands need the same Taube home and a compatible `taube` executable on PATH.

The plugin runs the permission commands through Claude Code’s Bash tool. It polls `taube sessions permissions` about every 15 seconds and sends each decision with `taube sessions permission`. Without an allow rule, Claude Code asks for approval on every poll. Add both rules to the calling session’s Claude Code settings, for example `.claude/settings.json` in the project:

```json
{
  "permissions": {
    "allow": [
      "Bash(taube sessions permissions *)",
      "Bash(taube sessions permission *)"
    ]
  }
}
```

The first rule covers the poll and the second covers the answer. They allow the Taube commands only. A grant still needs the caller’s Bash policy to allow the delegated command and Claude to authorize `mcp__taube__grant_once`. With the second rule, the calling session can also send a decision from its own Bash tool without a prompt.

The plugin waits while the worker runs. Each request in `taube sessions permissions ID --wait` includes the tool title, kind, and a description of what needs approval. The description shows the shell command and directory, file paths for edits, deletes, and moves, the fetch URL, or a sanitized input summary. The caller sees the exact command and URL. Taube does not redact a secret inside them, such as a bearer header, `--token=…`, `password=…`, or a URL query parameter, and the tool title can carry the same text. Only the input summary redacts values: those under credential-like field names, and those of credential-like long options such as `--token=…` or the item after `--token` in an argument list. The shell command string itself stays unredacted. Relay grants currently work for Codex shell requests. The current Claude adapter does not report a directory for Bash requests, so the relay shows them for refusal or cancellation only; a CLI caller can still answer them with `taube sessions permission`. Additional shell inputs such as sandbox overrides appear in the description. Long details carry a truncation marker. If Taube cannot identify a subject, it cancels the request and fails the dispatch with `permission_required`. These details are available on the live caller-scoped channel and stay out of turn history.

Use `--include-action` for the additional structured shell or edit payload. The relay uses the complete shell action to check and grant commands in the caller’s directory. Requests without a grantable shell action appear in the pane for refusal or cancellation.

**Separate Git worktrees.** Claude Code 2.1.335 checks Bash permissions in the calling session’s current directory. Its permission-check API accepts no working-directory override. If the child requests a command in a sibling worktree or a different subdirectory, the plugin refuses it, even when both worktrees share Git history and the caller has an exact allow rule. To use the relay for that worktree, start the calling Claude session in the directory where the child will run the command.

Claude checks its Bash policy against the exact command without executing it. In manual or accept-edits mode, the terminal shows the directory, command, and offered option IDs. Select a one-time option or cancel. In Auto mode, a Bash denial refuses the request, an unresolved check opens the pane, and an allow can proceed directly when there is exactly one offered one-time grant. Other modes fail closed. Every positive decision also requires Claude to authorize the native tool `mcp__taube__grant_once` with that command, directory, session, request and option. Claude can deny this tool even after a click. Bash policy is checked again after the grant tool returns. The plugin never selects a persistent grant.

For example, the caller can allow a particular `git push` and deny `gh pr create` in the same directory. The nonexecuting Bash check consults rules and mod checks. Classic PreToolUse hooks and the Auto classifier run on the **delegated grant tool** when the host calls for them. The relay refuses a grant when a classic PreToolUse or PermissionRequest hook in the effective settings could match Bash. Execution-time policies supplied elsewhere, such as a separate plugin, need to cover the delegated grant tool. A grant authorizes one ACP operation. Git or GitHub credentials and repository write access still come from the child's environment. If the child only asks “May I push?” in chat, there is no ACP request to review.

Run the slash command again for another request. Closing the pane leaves it unanswered. The worker expires it after 60 seconds and refuses late choices, including after the job finishes or stops. New conversations and older records without a saved mode default to `deny`. Only runs in caller mode expose the permission channel.

Follow-ups with `dispatch --session`, `dispatch --alias`, `sessions resume`, and `sessions continue` inherit the source run’s saved mode. Pass `--permission-mode caller` or `--permission-mode deny` to override it when starting a new run. Queued prompts use the live run’s mode. After a caller-mode run fails with `permission_required`, use `taube sessions continue SESSION_ID` and review requests against the new run’s ID.

This path requires Claude Code terminal mods (tested with 2.1.335). Codex exposes input and elicitation requests to its app-server client. Grok Build renders question and MCP elicitation cards. The Taube plugins for those hosts currently ship shared skills, with no executable permission relay. Standalone skill installs also lack the Claude mod. A custom caller can use `taube sessions permissions ID --wait` to poll and `taube sessions permission` to forward a decision under its own host policy.

If the caller selects a reject option and the adapter ends that turn with `cancelled`, Taube records a failed run with exit code 1 and `failure.code: "permission_rejected"`. An adapter can also continue after a rejection and finish normally. An explicit `taube sessions stop` still records an interruption with exit code 130.

Taube writes its own notices to stderr and buffers adapter stderr separately. On adapter failures, it can print the last 8 KiB. It discards buffered adapter output when it denies a permission request or interrupts a dispatch. Set `TAUBE_DEBUG=1` to stream adapter stderr live during foreground dispatch and auth checks.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Installation](plugins/taube/skills/taube-docs/references/installation.md) | npm, GitHub, native host plugins and standalone skills |
| [CLI reference](plugins/taube/skills/taube-docs/references/cli.md) | Commands and flags, streams and structured output, authentication, permissions, and exit codes |
| [Session coordination](plugins/taube/skills/taube-docs/references/cli.md#coordinate-parallel-dispatches) | Detached jobs, dispatcher scopes, follow-ups, and waiting for results |
| [Development](https://github.com/lorenzh/taube/blob/main/docs/development.md) | Local checks, plugin integration tests, and releases |

[MIT license](LICENSE)
