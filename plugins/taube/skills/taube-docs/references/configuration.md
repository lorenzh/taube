# Configuration

Taube keeps its settings in `config.json` in the Taube home. This guide covers dispatch defaults and session limits. The `hosts.NAME` configuration for SSH hosts is [**Experimental**](remote-hosts.md#remote-hosts). For targets and launchers, see the [CLI reference](cli.md#targets-and-launchers).

## Configure dispatch defaults

Taube reads `$LOSOFT_TAUBE_HOME/config.json`, which defaults to `~/.taube/config.json`. For example:

```json
{
  "defaults": {
    "permissionMode": "deny",
    "output": "json",
    "targets": {
      "claude": {"sessionMode": "plan", "model": "latest", "effort": "high"}
    }
  }
}
```

This example favors read-only reviews. Choose defaults for the jobs you actually run. Check advertised modes with `taube surfaces TARGET --models`.

| Local job | Target `sessionMode` | `permissionMode` | Reason |
| --- | --- | --- | --- |
| Writer in its own worktree | Claude `auto` or Codex `agent` | `caller` | Allow routine work and keep a waiter for exceptions. |
| Review or research | Claude `plan` or Codex `read-only` | `deny` | Limit access and cancel unexpected requests. |
| Human decisions | `default` if advertised | `caller` | Route each unmatched request to the person supervising the job. |

Keep allowances empty for reviews and human decisions. Avoid `bypassPermissions` and `agent-full-access`. For mixed workloads, override both modes per dispatch. Compare `sessionMode.applied` with `sessionMode.requested` and report any mismatch before proceeding. See [Choose a session mode and a permission mode](permissions.md#choose-a-session-mode-and-a-permission-mode).

A CLI flag wins over a target override, then a global default, then the built-in value. Target lookup tries the typed ID, target ID and registry ID in order. Set `permissionMode` (`deny` or `caller`), `allow` and `output` (`text` or `json`) globally or per target. The built-ins are `deny`, an empty allowance list and `text`. Allowances merge in global, target, CLI order with exact duplicates removed. Set `model`, `effort` and `sessionMode` per target. The deprecated key `mode` still reads as `sessionMode` for one minor release. Group member `model=` and `effort=` count as CLI flags. A group with caller permissions, write allowances or a requested session mode needs `--worktree` or `--shared-cwd`.

`latest` uses the adapter's current model ID in the dispatch directory. Discovery exposes it as `currentModelId`. `--session-mode ID` requests an advertised session mode independently of Taube's permission policy. See [Session mode and permission mode](permissions.md#session-mode-and-permission-mode). An unavailable session mode records a warning and keeps the adapter default. Both edit-mode flags strictly require the [mapped session mode](permissions.md) to be advertised and confirmed. Choose one of `--session-mode`, `--accept-edits` and `--no-accept-edits`. Records include `sessionMode.requested` and `sessionMode.applied`, with `null` for unknown values.

Set `interruptNote` (`true` or `false`) globally or per target. With the built-in `true`, the message of a successful [interrupt](follow-ups.md#interrupt-the-running-turn) starts with `The previous step was interrupted. Check the current state before continuing.` and a blank line. A new dispatch resolves the value and stores it on its run. Config edits do not change a running dispatch.

Follow-ups inherit the source run's permissions, allowances, selection, requested session mode and `interruptNote`. `--allow` on a follow-up that starts a new run replaces the inherited allowances instead of adding to them. `--no-allow` clears the configured or inherited list. A follow-up queued on a running session cannot change its allowances or permission mode. A resumed run requests the session mode again. Existing explicit permission overrides still apply. Follow-up output uses the CLI flag, then global `defaults.output`, then `text`.

```sh
taube config get
taube config get defaults.targets.claude
taube config set defaults.allow read,search
taube config add defaults.allow edit
taube config remove defaults.allow search
taube config set defaults.targets.claude '{"model":"latest","effort":"high"}'
taube config unset defaults.targets.claude.effort
taube config set defaults.interruptNote false
taube config list --effective --target claude --output json
```

Each config command accepts `--output text|json`. Paths start at the file root. Bare `get` and `list` show the configuration with `mcpServers` masked as `[private]`. A missing file reads as an empty object. A missing key on `get` exits 1. Mutations validate before replacing the file under a lock, preserving unrelated keys. You can also set queue limits. The `agents` block is read-only through this command. JSON reads and mutations return `{key,value}`, with a null key for the whole file. Validation errors include `error.code`, `error.path` and `error.message`.

Effective inspection reports `target`, `values` and `sources`. It keeps `latest` unresolved and starts no adapter. Dispatch JSON, detached receipts and group participants include the same structure as `dispatchDefaults`, with explicit flags marked `cli`.

## Connect external MCP servers

For a new local conversation outside workflows, pass one ACP server object per `--mcp-server`. For example, connect to a trusted HTTP service for one job.

```sh
taube dispatch claude --mcp-server '{"name":"docs","type":"http","url":"http://localhost:8787/mcp","headers":[]}' --prompt 'Find the setup guide.'
```

With external MCP servers configured, Taube suppresses adapter stderr after initialization, even with `TAUBE_DEBUG=1`, because an adapter can echo credentials.

For recurring access, edit the top-level `mcpServers` array in `config.json`. This example registers an SSE service and a stdio executable. Replace the addresses and paths with your own.

```json
{
  "mcpServers": [
    {"name":"search","type":"sse","url":"https://search.example.org/sse","headers":[{"name":"Accept","value":"text/event-stream"}]},
    {"name":"docs","type":"stdio","command":"/opt/bin/docs-mcp","args":["/srv/docs"],"env":[]}
  ]
}
```

Use unique names and reserve `taube-caller` for [caller tools](permissions.md#answer-a-caller-question). Supply `headers` for HTTP and SSE, or an absolute `command`, `args` and `env` for stdio. Headers and environment entries are arrays of name/value pairs. Taube checks advertised HTTP and SSE support before prompting and fails with `mcp_transport_unsupported` if missing. Stdio needs no transport advertisement. If the adapter rejects the session (`mcp_registration_failed`), check the server settings before retrying.

CLI entries replace the entire configured list for that conversation. Queued messages, follow-ups, `sessions resume` and `sessions continue` keep the original registrations even after config changes. Start a new conversation to change access. Remote jobs and workflow steps skip these defaults.

Trust both the adapter and the server. Stdio can run local code. The adapter receives the registrations, and private session files store them in plain text. Protect those files and `config.json`. Keep secrets out of command arguments, process listings and shell history.

## Limit concurrent sessions

Set positive integers in the Taube home's `config.json`:

```json
{"maxSessions":8,"maxSessionsPerTarget":{"claude":4},"queueTimeoutMs":600000}
```

`maxPendingQuestions` is a nonnegative per-home integer. It defaults to eight. Set it to zero to disable question admission. An open question keeps its session's existing global and target execution slots, so a single-slot target can be occupied by one [unanswered question](permissions.md#answer-a-caller-question).

Omit a limit for unlimited capacity. Per-target limits match the typed ID, target ID or registry ID. Dispatch, resume and continue accept `--queue-timeout-ms MS` to override the configured timeout. Without a timeout a queued session waits indefinitely. A timeout sets failure code `queue_timeout` and exit code 1.

Each limited dispatch registers a queued session. Detached registration returns `status: "registered"` and `queue: {"position":1,"pool":"local"}`. Position is a one-based snapshot. Taube starts sessions in ticket order among targets with available capacity. Foreground dispatch prints a notice to stderr if it has to wait. `startedAt` records registration, `queuedAt` records entry into the queue and `runStartedAt` records admission. `timing.slotWaitMs` measures the wait for capacity.

List queued sessions with `taube sessions list --status queued`. Wait and watch follow them through startup. Stop interrupts a queued session before the adapter starts. Send and compact require a running adapter. A queued message waits for delivery on that adapter and consumes no extra slot.

Taube counts running sessions started before a limit was set. Older versions can start additional adapters without checking limits. A legacy session with unknown ownership is excluded from capacity. If a crashed runner left a startup marker, or its adapter is in another PID namespace, verify the adapter has stopped and use `taube sessions stop ID --force` to release the retained capacity. Prune keeps a terminal session and its lease files while it holds a slot.

[CLI reference](cli.md) · [Concepts](concepts.md)
