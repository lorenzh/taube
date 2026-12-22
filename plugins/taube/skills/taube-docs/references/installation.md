# Installation

You need Node.js 22.13 or later and npm. Sign in to each target agent you plan to use.

The `taube` bin loads command-specific modules from the package’s `dist/` directory. If you copy a build, keep that directory together.

Run Taube from a shell or script without a global install.

```sh
npx @losoft/taube surfaces
```

In scripts, use `npx --yes @losoft/taube` to skip the npm install prompt. See the [CLI reference](cli.md) for dispatch examples and options.

`@losoft/taube@latest` is the stable version. `@losoft/taube@next` is the most recent prerelease from `main`. The **Release** workflow checks for a new build nightly at 02:17 UTC. Maintainers can run it sooner from `main` with `publish_next` selected.

## Install standalone skills

Codex, Claude Code and Grok Build share these skills.

| Skill | When to use it |
| --- | --- |
| `taube-dispatch` | Starts jobs, handles permission requests and collects results from new or existing runs. |
| `taube-orchestrating` | Split a task among parallel agents and verify their results. |
| `taube-cross-family-review` | Ask another model family to review a change and recheck fixes. |
| `taube-workflow` | Authors, validates and runs workflow files. |
| `taube-docs` | Look up commands, flags and follow-ups offline. |

List the available skills or install one by name.

```sh
npx skills add lorenzh/taube --list
npx skills add lorenzh/taube --skill taube-dispatch
```

Choose the host where you want to use the skill. For a project install in Codex without prompts, run the following command.

```sh
npx --yes skills add lorenzh/taube --skill taube-dispatch taube-workflow taube-docs taube-orchestrating taube-cross-family-review --agent codex --yes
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

## Install on a remote host

[**Experimental**](remote-hosts.md#remote-hosts). [Configure the SSH destination](remote-hosts.md#connect-and-check-a-host) and connect in a terminal. For a configured host named `build-a`, first verify the launcher without installing software or starting adapter login checks.

```sh
taube hosts connect build-a --no-check
taube hosts check build-a --no-install --skip-auth --json
```

With `command` omitted, Taube checks the managed installation for the invoking CLI’s version, then searches the login PATH. It saves the verified launch environment. An explicit command such as `["taube"]` uses the SSH batch environment instead. Recheck after configuration changes. For `taube_missing`, run `taube hosts check build-a --skip-auth` in a terminal to review the installation offer. Only use `--install` with prior approval for that installation. The managed install needs Node.js 22.13+ and npm on the login PATH.

Sign in to the adapter on the receiver. Run `taube auth check codex --host build-a` to refresh Codex, or repeat the host check without `--skip-auth` to probe eligible installed adapters. Inspect `taube hosts --json` for active inventory. [Automatic placement](remote-hosts.md#choose-a-host) needs approval for the connection, compatible read-only inspection, matching labels, an available launcher and free global and target slots. Look for `authenticated: true`, `checkStatus: "ok"` and `authState` of `authenticated` or `not_required`. A legacy boolean alone is insufficient. An unknown check leaves the adapter ineligible. A successful turn on an explicitly requested named host also records a positive observation.

## Install your host plugin

Each plugin includes all five skills.

### Codex

```sh
codex plugin marketplace add https://github.com/lorenzh/taube.git
codex plugin add taube@taube-plugins
```

Start a new Codex session. Type `$` and select `taube-dispatch`, `taube-docs`, `taube-orchestrating`, `taube-workflow`, or `taube-cross-family-review`.

### Claude Code

```sh
claude plugin marketplace add https://github.com/lorenzh/taube.git
claude plugin install taube@taube-plugins
```

Start a new Claude Code session and run `/taube:taube-dispatch`, `/taube:taube-docs`, `/taube:taube-orchestrating`, `/taube:taube-workflow`, or `/taube:taube-cross-family-review`.

The Claude Code plugin also adds `/taube-permissions SESSION_ID` for reviewing a delegated permission request. See [Answer a live permission request](permissions.md#answer-a-live-permission-request).

### Grok Build

```sh
grok plugin install 'lorenzh/taube#plugins/taube' --trust
```

`--trust` confirms that you trust the plugin from this repository. Start a new Grok Build session and run `/taube-dispatch`, `/taube-docs`, `/taube-orchestrating`, `/taube-workflow`, or `/taube-cross-family-review`.

[CLI reference](cli.md)
