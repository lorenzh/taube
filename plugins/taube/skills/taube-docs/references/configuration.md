# Configuration

Set defaults for your dispatches, connect MCP servers and limit how many sessions run at once. For targets and launchers, see the [CLI reference](cli.md#targets-and-launchers). The `hosts.NAME` configuration for SSH hosts is [**Experimental**](remote-hosts.md#remote-hosts).

## Configure dispatch defaults

Taube keeps its settings in `config.json` in the Taube home. That is `~/.taube/config.json`, or `$LOSOFT_TAUBE_HOME/config.json` if you set that variable. For example:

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

With this example, Claude only plans and can't get extra permissions, which fits reviews. Choose defaults for the jobs you actually run. `taube surfaces TARGET --models` shows the session modes a target advertises.

| Local job | Target `sessionMode` | `permissionMode` | Reason |
| --- | --- | --- | --- |
| Writer in its own worktree | Claude `auto` or Codex `agent` | `caller` | Routine work goes on, and a waiter handles the exceptions. |
| Review or research | Claude `plan` or Codex `read-only` | `deny` | Access is limited and unexpected requests are cancelled. |
| Human decisions | `default` if advertised | `caller` | Each unmatched request goes to the person who supervises the job. |

Keep allowances empty for reviews and human decisions. Avoid `bypassPermissions` and `agent-full-access`. If your jobs vary, override both modes per dispatch. Compare `sessionMode.applied` with `sessionMode.requested` and report any mismatch before you go on. See [Choose a session mode and a permission mode](permissions.md#choose-a-session-mode-and-a-permission-mode).

### Change settings from the command line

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

Paths start at the root of the file. Each command accepts `--output text|json`.

- `get` without a key and `list` show the whole configuration, with `mcpServers` masked as `[private]`. A missing file reads as an empty object. `get` with a missing key exits 1.
- Changes are validated and written under a lock. Other keys stay as they are.
- You can also set the queue limits `maxSessions`, `maxSessionsPerTarget` and `queueTimeoutMs`. These commands can't change `agents`, `mcpServers` or `maxPendingQuestions`. Edit the file for those.
- With JSON output, reads and changes return `{key,value}`, with a null key for the whole file. Validation errors have `error.code`, `error.path` and `error.message`.

`list --effective` shows what a dispatch would use, as `target`, `values` and `sources`. It starts no adapter, so `latest` stays unresolved. Dispatch JSON, detached receipts and group participants have the same structure as `dispatchDefaults`, with explicit flags marked `cli`.

### Settings and their defaults

| Setting | Where | Built-in value |
| --- | --- | --- |
| `permissionMode` (`deny` or `caller`) | Global or per target | `deny` |
| `allow` (a list) | Global or per target | Empty |
| `output` (`text` or `json`) | Global or per target | `text` |
| `interruptNote` (`true` or `false`) | Global or per target | `true` |
| `model`, `effort`, `sessionMode` | Per target | The adapter's default |

A CLI flag wins over a target setting, a target setting over a global one, and that over the built-in value. Allowances are different: they add up in the order global, target, CLI, without exact duplicates. Taube looks up the target by the ID you typed, then the target ID, then the registry ID.

In a group, `model=` and `effort=` of a member count as CLI flags. A group with caller permissions, write allowances or a requested session mode needs `--worktree` or `--shared-cwd`.

- **`latest`** as a model uses the adapter's current model ID in the dispatch directory. Discovery shows it as `currentModelId`.
- **`sessionMode`** is separate from Taube's permission mode, see [Session mode and permission mode](permissions.md#session-mode-and-permission-mode). If the adapter doesn't advertise the mode, the run records a warning and keeps the adapter's default. `--accept-edits` and `--no-accept-edits` are strict: the [mapped session mode](permissions.md#turn-edits-on-or-off) must be advertised and confirmed. Use only one of these two or `--session-mode`. Records have `sessionMode.requested` and `sessionMode.applied`, with `null` for unknown values. The deprecated key `mode` still reads as `sessionMode` for one minor release.
- **`interruptNote`** puts `The previous step was interrupted. Check the current state before continuing.` and a blank line in front of the message of a successful [interrupt](follow-ups.md#interrupt-the-running-turn). A new dispatch saves the value on its run, so a later change doesn't affect a running dispatch.

### Defaults and follow-ups

A follow-up doesn't read these defaults again, except for the output. It inherits the permissions, allowances, model, effort, requested session mode and `interruptNote` of the source run, and requests the session mode again.

When a follow-up starts a new run, `--allow` replaces the inherited allowances instead of adding to them, `--no-allow` clears them and `--permission-mode` overrides the permission mode. A follow-up queued on a running session can't change its allowances or permission mode.

The output comes from the CLI flag, then the global `defaults.output`, then `text`.

## Connect external MCP servers

An MCP server gives the agent more tools. To add one for a single job, pass an ACP server object with `--mcp-server`, once per server. This works for a new local conversation outside workflows. Here Claude can use an HTTP service you trust:

```sh
taube dispatch claude --mcp-server '{"name":"docs","type":"http","url":"http://localhost:8787/mcp","headers":[]}' --prompt 'Find the setup guide.'
```

To use servers in every new conversation, edit the top-level `mcpServers` array in `config.json`. This example has an SSE service and a local executable. Replace the addresses and paths with your own.

```json
{
  "mcpServers": [
    {"name":"search","type":"sse","url":"https://search.example.org/sse","headers":[{"name":"Accept","value":"text/event-stream"}]},
    {"name":"docs","type":"stdio","command":"/opt/bin/docs-mcp","args":["/srv/docs"],"env":[]}
  ]
}
```

- Names must be unique. `taube-caller` is reserved for [caller tools](permissions.md#answer-a-caller-question).
- HTTP and SSE servers need `headers`. Stdio servers need an absolute `command`, `args` and `env`. Headers and environment entries are arrays of name/value pairs.

`--mcp-server` replaces the entire configured list for that conversation. Queued messages, follow-ups, `sessions resume` and `sessions continue` keep the servers of the conversation, even if you change the config. Start a new conversation to change them. Remote jobs and workflow steps don't use these defaults.

### Protect your credentials

Trust both the adapter and the server. A stdio server can run local code. The adapter receives the registrations, and private session files store them in plain text. Protect those files and `config.json`. Keep secrets out of command arguments, process listings and shell history.

An adapter can echo credentials. With external MCP servers, Taube therefore suppresses adapter stderr after initialization, even with `TAUBE_DEBUG=1`.

### If a server fails

- `mcp_transport_unsupported`: the adapter doesn't advertise HTTP or SSE support. Taube checks this before the prompt. Stdio needs no advertised support.
- `mcp_registration_failed`: the adapter rejected the session. Check the server settings before you retry.

## Limit concurrent sessions

By default, there is no limit. To set one, put positive integers in the `config.json` of the Taube home:

```json
{"maxSessions":8,"maxSessionsPerTarget":{"claude":4},"queueTimeoutMs":600000}
```

Here at most eight sessions run at once, and at most four of them on Claude. A new session above the limit becomes a queued session. It waits up to ten minutes for a free slot.

| Setting | Without it |
| --- | --- |
| `maxSessions` | No limit for the Taube home |
| `maxSessionsPerTarget` | No limit per target. Keys match the typed ID, target ID or registry ID. |
| `queueTimeoutMs` | A queued session waits indefinitely |

`--queue-timeout-ms MS` overrides the timeout on dispatch, resume and continue. On a timeout, the run fails with failure code `queue_timeout` and exit code 1.

### Work with queued sessions

Taube starts sessions in ticket order among targets that have a free slot. A foreground dispatch prints a notice to stderr if it has to wait. A detached one returns `status: "registered"` and `queue: {"position":1,"pool":"local"}`. The position counts from one and is a snapshot.

`startedAt` is the time of registration, `queuedAt` the time the session entered the queue and `runStartedAt` the time it got its slot. `timing.slotWaitMs` is the wait for capacity.

List queued sessions with `taube sessions list --status queued`. `sessions wait` and `sessions watch` follow them through the start, and `sessions stop` ends one before its adapter starts. `sessions send` and `sessions compact` need a running adapter.

A queued message is something else: it waits for an adapter that is already running and takes no extra slot.

### Limit open questions

`maxPendingQuestions` limits how many [agent questions](permissions.md#answer-a-caller-question) can be open at once in the Taube home. The default is eight. Zero turns questions off. An open question keeps the slots of its session, so one unanswered question can block a target that has a single slot.

### If a slot stays taken

If a runner crashed and left a startup marker, or its adapter is in another PID namespace, its slot stays taken. **Check that the adapter has stopped**, then free the slot with `taube sessions stop ID --force`. Prune keeps a finished session and its lease files while it holds a slot.

Running sessions that started before you set a limit count too. Older Taube versions can start more adapters without checking the limits. A legacy session with unknown ownership isn't counted.

[CLI reference](cli.md) · [Concepts](concepts.md)
