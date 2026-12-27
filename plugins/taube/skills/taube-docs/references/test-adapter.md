# Test with a local ACP adapter

Try dispatches, follow-ups and permissions without calling a real agent. `@losoft/taube` installs `taube-test-acp`, a small adapter that echoes your prompt or plays a script. It uses no model, credentials or network.

Run the dispatch examples from a coding agent that Taube detects. In a standalone terminal, [supply a caller identity](cli.md#identify-the-calling-conversation) on each dispatch, for example `--caller-harness shell --caller-session-id tools-demo`.

```sh
taube registry add local-echo --argv "$(command -v taube-test-acp)"
taube dispatch local-echo --prompt 'Hello'
```

The reply is `test-acp: Hello`. The adapter joins prompt text blocks with newlines and ignores other blocks. It reads ACP from stdin, writes ACP to stdout and sends diagnostics to stderr.

## Play a scenario

A scenario scripts the replies. Save this as `scenario.json` and pass its path with `--scenario`.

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

Each ACP session starts at the first step. Each step matches the full prompt text. A mismatch or an extra prompt returns an ACP invalid-parameters error, and the scenario stays at the same step.

| Field | What it does |
| --- | --- |
| `prompt` | The text to match. Required. |
| `text`, `chunks` or `error` | The reply. Use exactly one. Text and chunks end the turn normally. |
| `delayMs` | Waits 0 to 10,000 milliseconds before the reply or error. An optional integer. |
| `permission` | With `true`, the step first asks the client for permission to fetch a URL. An `allow` answer continues the step. Any other answer ends the turn as cancelled. |
| `onCancel` | How the step reacts to `session/cancel`, for testing interrupts. `cancelled` (the default) ends the turn as cancelled. `ignore` keeps the step running until its reply. `error` fails the prompt with JSON-RPC error `-32800`. |

If you cancel an active turn, its step counts as used.

### Script caller tools

A dispatched agent can get tools to reach its caller: `ask_caller`, `progress` and `brief`. To test them, a step can call them through `toolCalls`.

The test adapter doesn't qualify for these tools under the ordinary checks. For a trusted local test only, set `TAUBE_TEST_CALLER_TOOLS=1` on the **Taube dispatch process**. Keep this switch out of your shell profile and real dispatches.

Save this as `tools.json` and run the commands below in a plain shell. Omit both caller flags if Taube detects your conversation.

```json
{
  "steps": [{
    "prompt": "Check the brief",
    "toolCalls": [{ "name": "brief", "contains": "Check the brief" }],
    "text": "Brief received"
  }]
}
```

```sh
taube registry add local-tools --argv "$(command -v taube-test-acp)" --scenario "$PWD/tools.json"
TAUBE_TEST_CALLER_TOOLS=1 taube dispatch local-tools --require-caller-tool brief \
  --caller-harness shell --caller-session-id tools-demo --prompt 'Check the brief'
```

Expect `Brief received` after the adapter checks the tool result. Without the test switch, `--require-caller-tool brief` stops this dispatch before prompting with `required_tool_unavailable`.

`toolCalls` is an array. The calls run in order before the scripted reply. Each call has a `name` and optional `arguments`. Add `contains` to check a substring of the serialized tool result, or set `isError` to test a rejected call.

For a late answer with a generated question ID, set `prompt` to `"Caller answer for question "` and `promptPrefix` to `true` on the next step.

### Scenario validation and sessions

The adapter rejects unknown properties in the scenario, a step or the `error` object of a step.

Sessions live in memory, and each new Taube dispatch starts a fresh one. To send several prompts to the same session, use an ACP client.

For an in-process ACP test, import `createTestAgent` from `@losoft/taube/test-acp`. Pass a scenario to the factory or omit it for echo. The factory returns an SDK agent for one connection. Call `.connect(...)` to start it.

[CLI reference](cli.md)
