# Development

Run the checks from a local copy of the repository.

```sh
bun install --frozen-lockfile
bun run build
bun run check
bun test
```

Tests that spawn the CLI run with a default timeout of 30 seconds. On a slow host, set `TAUBE_TEST_TIMEOUT_SCALE` to multiply this default and the scaled timers in the registry and session wait tests. Where the sandbox denies listening on `127.0.0.1`, the registry tests that need a loopback server are skipped and the reason is printed.

```sh
TAUBE_TEST_TIMEOUT_SCALE=4 bun test
```

To test home resolution in a dev build, run `taube --print-home` with that build on PATH. Use the exit status to check support independently of the package version.

## Measuring CLI startup

Run `bun scripts/measure-startup.ts dist/cli.js` before and after a startup change. The optional path can point to an installed package's bin. The script prints the host model, architecture, Node version and entry path, then times a fresh Node process for every invocation. It creates temporary homes with 0 and 100 completed sessions and verifies the listing count. For each command and home it reports the first invocation and seven subsequent invocations, including their median. The OS page cache is left in place. These first-run measurements do not measure a cold boot.

Keep the SDK, Zod, installation and model discovery off the startup paths for version, home, help and session list/watch/wait. CI traverses the built bin's static imports after bundling. Source-level dynamic imports alone did not isolate the SDK in the original unsplit npm build.

### Host measurements for #63

Both builds used Bun 1.4.2. The bin ran under Node v24.19.0 on a shared Linux x64 host (Intel Xeon Gold 6342). Times in milliseconds include startup, command execution and exit.

| Command | Session records | First run, 3a49b88 | First run, split build | Warm median, 3a49b88 | Warm median, split build |
| --- | ---: | ---: | ---: | ---: | ---: |
| `--version` | 0 | 180.8 | 121.4 | 188.0 | 72.3 |
| `--print-home` | 0 | 171.8 | 64.8 | 179.4 | 64.4 |
| `sessions list` | 0 | 207.7 | 92.6 | 177.8 | 89.4 |
| `--version` | 100 | 194.8 | 84.0 | 184.8 | 79.5 |
| `--print-home` | 100 | 182.4 | 59.2 | 210.4 | 70.6 |
| `sessions list` | 100 | 288.1 | 114.3 | 237.5 | 123.4 |

In the baseline `node --cpu-prof dist/cli.js --version` profile, 30 of 144 samples landed in Node's ES module compiler, 17 in Zod and 7 in the ACP SDK. The split build had 49 samples, including 14 in Node's bootstrap/realm module and 11 in Undici. The installed bin executes JavaScript, so TypeScript stripping contributes no startup work. Listing 100 records still cost about 34 ms over listing an empty home after the change, including reading, sorting and printing.

An exploratory split-only build still loaded the installation module on startup. Deferring the target and installation paths as well reduced the empty-home warm version median from 76 to 65 ms in that comparison. Raspberry Pi measurements remain open.

## Optional integration tests

To run installation checks for Codex, Claude Code, and Grok Build, put `codex`, `claude`, and `grok` on your `PATH`. The tests use isolated configuration directories and do not send model prompts.

```sh
TAUBE_TEST_NATIVE_PLUGINS=1 bun test test/plugins.test.ts
```

To exercise the Claude Code permission pane against the synthetic ACP adapter, install Claude Code and tmux and run the terminal test on Linux. It uses a temporary host configuration, a private tmux socket, and a loopback model URL. The fixture emits structured ACP requests for a synthetic push and PR creation. The tests compare the option IDs received by the worker under manual and Auto policies. The same push rule grants once in the calling directory and refuses in a linked worktree of the same fixture repository. Neither command executes.

```sh
TAUBE_TEST_CLAUDE_TUI=1 bun test test/detach.test.ts -t 'Claude terminal forwards'
```

Edit the CLI, installation, discovery, and session follow-up guides in `plugins/taube/skills/taube-docs/references/`. The standalone installer copies that directory with the skill. The corresponding files under `docs/` link to the same guides.

Contributions go through pull requests. CI checks the build, types, formatting, tests, and synchronized patch versions.

Use a Conventional Commits title such as `fix(cli): handle empty input`. The scope is optional. Add `!` before the colon for a breaking change. Squash-merge each pull request with its title as the commit subject.

The bot prepares the release notes in its release PR before publication. It groups squash commit subjects since the previous release by type and marks breaking changes.

The nightly **Release** workflow runs at 02:17 UTC and publishes new builds of `main` to `@losoft/taube@next`. For an earlier build, run **Release** from `main` with `publish_next` selected. See the [release instructions](releasing.md#publishing) for the command.

Merging the bot's release PR publishes the stable package to `@losoft/taube@latest`. The publish job waits for npm's version metadata and verifies the tarball's integrity. Then the workflow creates the GitHub Release from the approved notes.

[Taube README](../README.md) · [Installation](installation.md) · [CLI reference](cli.md)

## Remote host release check

Before each release that touches remote code, run `bun run test:remote` on a Linux machine with Docker Compose, OpenSSH, Node, Bun, installed project dependencies and the `v0.6.0` tag. Prepare the fixture image once with `docker build -t taube-remote-test:node24 test/remote`. The check packs the candidate and the tagged older CLI locally, generates temporary SSH keys, preloads trusted host keys and runs on a private Compose network. It reports each SSH, placement and Git case and removes the containers on exit. The ordinary Bun suite uses a fake SSH executable and local Git repositories.
