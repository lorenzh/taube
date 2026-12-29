# Installation

If you use Codex, Claude Code or Grok Build, start with the [plugin for your agent](#install-your-host-plugin). It's all you need there. The other sections are for you if you use Taube from the shell, want only the skills or run jobs on another machine.

You need Node.js 22.13 or later with npm. Sign in to every agent you want to hand work to.

## Run it without installing

```sh
npx @losoft/taube surfaces
```

This lists the agents Taube finds on your machine. In a script, use `npx --yes @losoft/taube`, so that npm doesn't stop to ask. All commands are in the [CLI reference](cli.md).

`@losoft/taube@latest` is the stable version. `@losoft/taube@next` is the most recent prerelease from `main`, built at night when something changed.

## Install standalone skills

For an agent without a Taube plugin, install the skills on their own. The plugins contain the same ones.

| Skill | When to use it |
| --- | --- |
| `taube-dispatch` | Start jobs, handle permission requests and collect results from new or existing runs. |
| `taube-orchestrating` | Split a task among parallel agents and verify their results. |
| `taube-cross-family-review` | Ask another model family to review a change and recheck fixes. |
| `taube-workflow` | Write, validate and run workflow files. |
| `taube-docs` | Look up commands, flags and follow-ups offline. |

List the skills, or install one by its name.

```sh
npx skills add lorenzh/taube --list
npx skills add lorenzh/taube --skill taube-dispatch
```

The installer asks you which agent the skill is for. To skip the questions, name everything in the command. This example installs all five skills for Codex in the current project.

```sh
npx --yes skills add lorenzh/taube --skill taube-dispatch taube-workflow taube-docs taube-orchestrating taube-cross-family-review --agent codex --yes
```

## Install the CLI globally

```sh
npm install -g @losoft/taube
taube surfaces
```

## Install the CLI from GitHub

Use this only if you want the code from `main` before it is published. You also need Git and Bun 1.4.2 or later, and `bun` has to be on your `PATH` during the installation. With npm 12, add `--allow-git=root` to the install command.

```sh
npm install --prefix "$HOME/.local/share/taube" github:lorenzh/taube
export PATH="$HOME/.local/share/taube/node_modules/.bin:$PATH"
taube surfaces
```

Add the `export PATH` line to the startup file of your shell, so that `taube` is still there in the next session. If you copy a build somewhere else, copy the whole `dist/` directory. The command loads its parts from there.

## Install on a remote host

[**Experimental**](remote-hosts.md#remote-hosts). Taube also has to be installed on the machine that runs the job. [Configure the SSH destination](remote-hosts.md#connect-and-check-a-host) first. Then connect in a terminal and check whether Taube is already there. For a host named `build-a`, these commands install nothing and don't check any sign-in.

```sh
taube hosts connect build-a --no-check
taube hosts check build-a --no-install --skip-auth --json
```

If the check reports `taube_missing`, run `taube hosts check build-a --skip-auth` in a terminal. Taube then offers to install itself on the host. Use `--install` only if you already have approval for that installation. The host needs Node.js 22.13 or later and npm on its login PATH.

Taube looks for its own installation in the version of your local CLI first, then on the login PATH of the host. It saves the environment that worked. If you set an explicit command such as `["taube"]` for the host, Taube uses the SSH batch environment instead. Run the check again after you change the configuration.

Now sign in to the agent on that machine and let Taube check it. `taube auth check codex --host build-a` checks Codex only. The host check without `--skip-auth` covers all eligible installed adapters. See the result with `taube hosts --json`.

That is enough to send a job to a host by its name. If Taube should pick the host itself, the adapter must show `authenticated: true`, `checkStatus: "ok"` and an `authState` of `authenticated` or `not_required`. An unknown check or the older boolean alone isn't enough. A successful turn on a host you named also counts as a positive check. The other conditions are in [choose a host](remote-hosts.md#choose-a-host): approval for the connection, compatible read-only inspection, matching labels, an available launcher and free global and target slots.

## Install your host plugin

Every plugin comes with all five skills. Your agent picks one for your prompt, or you start it by its name.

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
