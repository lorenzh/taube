# Taube

Taube lets Codex CLI, Claude Code, and Grok Build hand tasks to each other from the terminal. You stay in the original conversation and get the other agent's answer there.

Taube connects directly to target adapters through the Agent Client Protocol (ACP). Each task starts a fresh session. The `taube-dispatch` skill calls the same CLI from each host.

[![Poster for the silent Taube dispatch demo video. Select it to open the video.](docs/media/dispatch-demo.jpg)](docs/media/dispatch-demo.mp4)

<details>
<summary>Play the demo in this README</summary>

![Animated demo of the Taube dispatch workflow](docs/media/dispatch-demo.gif)

</details>

In the silent demo, Claude reviews a missing `await` through `taube dispatch`. Taube Monitor then shows the same completed session with its prompt and answer.

## Try it

You need Node.js 22.13 or later and npm. Sign in to each target agent you plan to use. In scripts, `npx --yes` skips the npm install prompt.

```sh
npx --yes @losoft/taube surfaces
npx --yes @losoft/taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

`surfaces` lists the available targets. A foreground dispatch streams the assistant’s answer to standard output.

## Coordinate agents

Use the same dispatcher ID for jobs that belong together. With the CLI installed, start two sessions and wait for their results:

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt 'Summarize the changes.'
taube dispatch claude --detach --request-id review --prompt 'Review the changes for regressions.'
taube sessions wait --request-id implementation --request-id review --include-response
```

Open [Taube Monitor](https://github.com/lorenzh/taube-monitor) to follow sessions and inspect their conversations in a terminal.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Installation](docs/installation.md) | npm, GitHub, native host plugins and the standalone dispatch skill |
| [CLI reference](docs/cli.md) | Commands and flags, streams and structured output, authentication, permissions, and exit codes |
| [Session coordination](docs/cli.md#coordinate-parallel-dispatches) | Detached jobs, dispatcher scopes, follow-ups, and waiting for results |
| [Development](docs/development.md) | Local checks, plugin integration tests, and releases |

[MIT license](LICENSE)
