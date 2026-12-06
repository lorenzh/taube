# Installation

You need Node.js 22.13 or later and npm. Sign in to each target agent you plan to use.

Run Taube from a shell or script without a global install.

```sh
npx @losoft/taube surfaces
```

In scripts, use `npx --yes @losoft/taube` to skip the npm install prompt. See the [CLI reference](cli.md) for dispatch examples and options.

`@losoft/taube@latest` is the stable version. `@losoft/taube@next` is the most recent prerelease from `main`. The **Release** workflow checks for a new build nightly at 02:17 UTC. Maintainers can run it sooner from `main` with `publish_next` selected.

## Install standalone skills

Codex, Claude Code and Grok Build share these three skills.

| Skill | When to use it |
| --- | --- |
| `taube-dispatch` | Find targets and send a task to an agent. |
| `taube-collect` | Collect finished results from this dispatcher or wait for the next job to finish. |
| `taube-docs` | Look up commands, flags and follow-ups offline. |

List the available skills or install one by name.

```sh
npx skills add lorenzh/taube --list
npx skills add lorenzh/taube --skill taube-collect
```

Choose the host where you want to use the skill. For a project install in Codex without prompts, run the following command.

```sh
npx --yes skills add lorenzh/taube --skill taube-dispatch taube-collect taube-docs --agent codex --yes
```

## Install the CLI globally

```sh
npm install -g @losoft/taube
taube surfaces
```

## Install the CLI from GitHub

You also need Git and Bun 1.4.2 or later. Keep `bun` on your `PATH` during installation. If you use npm 12, add `--allow-git=root` to the install command.

```sh
npm install --prefix "$HOME/.local/share/taube" github:lorenzh/taube
export PATH="$HOME/.local/share/taube/node_modules/.bin:$PATH"
taube surfaces
```

Add the `export PATH` line to your shell startup file to use Taube in future sessions.

## Install your host plugin

Each plugin includes all three skills.

### Codex

```sh
codex plugin marketplace add https://github.com/lorenzh/taube.git
codex plugin add taube@taube-plugins
```

Start a new Codex session. Type `$` and select `taube-dispatch`, `taube-collect`, or `taube-docs`.

### Claude Code

```sh
claude plugin marketplace add https://github.com/lorenzh/taube.git
claude plugin install taube@taube-plugins
```

Start a new Claude Code session and run `/taube:taube-dispatch`, `/taube:taube-collect`, or `/taube:taube-docs`.

The Claude Code plugin also adds `/taube-permissions SESSION_ID` for reviewing a delegated permission request. See [Answer a live permission request](cli.md#answer-a-live-permission-request).

### Grok Build

```sh
grok plugin install 'lorenzh/taube#plugins/taube' --trust
```

`--trust` confirms that you trust the plugin from this repository. Start a new Grok Build session and run `/taube-dispatch`, `/taube-collect`, or `/taube-docs`.

[CLI reference](cli.md)
