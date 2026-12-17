# Test with a local ACP adapter

`@losoft/taube` installs the `taube-test-acp` executable. It reads ACP from stdin and writes ACP to stdout. It sends diagnostics to stderr. It uses no model, credentials, or network.

Run the dispatch examples from a coding agent that Taube detects. In a standalone terminal, [supply a caller identity](cli.md#identify-the-calling-conversation).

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

Two optional step fields help to test interrupts. With `"permission": true`, the step first asks the client for permission to fetch a URL. An `allow` answer continues the step; any other answer ends the turn as cancelled. `onCancel` sets how the step reacts to `session/cancel`: `cancelled` (the default) ends the turn as cancelled, `ignore` keeps the step running until its reply, and `error` fails the prompt with JSON-RPC error `-32800`.

Set a step’s `toolCalls` to an array of calls to `ask_caller`, `progress` or `brief`. Each call accepts a `name` and optional `arguments`. Add `contains` to check a substring of the serialized tool result, or set `isError` when testing a rejected call. Calls run in order before the scripted reply. For a late answer with a generated question ID, set `prompt` to `"Caller answer for question "` and `promptPrefix` to `true` on the next step.

Unknown properties in the scenario, a step, or a step's `error` object are rejected.

Sessions live in memory. Each new Taube dispatch starts a fresh session. Use an ACP client to send several prompts to the same session.

For an in-process ACP test, import `createTestAgent` from `@losoft/taube/test-acp`. Pass a scenario to the factory or omit it for echo. The factory returns an SDK agent for one connection. Call `.connect(...)` to start it.

[CLI reference](cli.md)
