# Surface discovery

Find out which agents you can use, how Taube starts them and which models they offer. A **target** is an agent you can dispatch to, such as `claude`. Taube talks to it through an **adapter**, a program that speaks the Agent Client Protocol (ACP). The **launcher** is the command that starts the adapter.

List the targets on this machine. This starts no adapter and contacts no SSH host.

```sh
taube surfaces --host local
```

| Field | What it tells you |
| --- | --- |
| `name` | The registry name, or the target ID if there is none. |
| `registryId` | The registry ID, if the target has one. It shows even when you use an alias. |
| `availability` | `installed` means that Taube selected a local launcher. |
| `launcher.command` | The registry launcher name or the configured executable. |
| `launcher.onPath` | Whether that executable is on `PATH`. |
| `launcher.source` | How dispatch selects the launcher for this directory. See the next table. |
| `authenticated`, `checkedAt` | The result and time of the last login check, from the cache. |
| `targets[].registry` | The registry entry. Since 0.4.0 you need `--full` to see it. Also works with `--models`. |

Without `--host local`, `taube surfaces` also reports your configured SSH hosts in `hosts[]`. The list in `targets[]` stays local. Taube probes approved open connections and hosts whose policy permits fresh connections. For [remote discovery](remote-hosts.md#inspect-hosts-and-adapters), use `taube surfaces --host NAME` for one destination or `taube surfaces --all-hosts` for every configured host. The latter accepts `--full`. You can't combine it with `--models`, `--caller`, `--registry` or `--host`.

These are the values of `launcher.source`:

| Source | Meaning |
| --- | --- |
| `user-config` | Dispatch uses the configured target’s literal argument array from the user registry overlay or legacy `config.json`. |
| `worktree-override` | Dispatch uses the target's `argv` from the local `.acpxrc.json`. Discovery keeps its arguments and environment private. |
| `path` | Dispatch uses the matching executable found on `PATH` or in an off-PATH user directory. |
| `registry-install` | Dispatch uses the active private install selected by `taube install`. |
| `managed` | Dispatch runs the pinned npm bin from Taube’s managed installation. |
| `npx` | Dispatch installs the pinned package with npm on POSIX or invokes npx on Windows. |
| `uvx` | Dispatch runs the pinned Python tool through uvx. |
| `unavailable` | Dispatch could not resolve a launcher. Check the launcher installation and the local `.acpxrc.json`. |

Taube never silently replaces a launcher. If a command from `.acpxrc.json` is missing, the target stays visible with the source `unavailable` and a diagnostic. If a launcher can't be resolved, dispatch fails before it registers a session. A launcher that resolves and then fails to spawn can leave a failed record.

## Configure a local launcher

To start a registry target with your own executable, put a file named `.acpxrc.json` directly in the directory you will pass to `--cwd`. This example starts Grok. Replace the path with your trusted executable.

```json
{
  "agents": {
    "grok-build": { "argv": ["/path/to/grok", "agent", "stdio"] }
  }
}
```

The entry must contain only `argv`. Taube starts the first element directly and passes the other strings literally, without shell expansion.

Review the executable and its arguments before a model probe, a login check or a dispatch. Each of them can execute project code with your account’s privileges. In a [managed checkout](remote-hosts.md#choose-a-checkout), the project launcher requires separate approval.

From the trusted directory, run `taube surfaces --host local` and check that the launcher source is `worktree-override`. Then try `taube surfaces grok-build --models --cwd "$PWD"`.

Taube looks for the entry in this order and takes the first match: the ID you typed, each `x-taube.profiles` key in order, then the registry ID. In an ordinary local checkout, an explicit `argv` in your user configuration takes priority over the file.

## Probe models and modes

Ask an adapter which models it offers in a directory. The probe opens an ACP session there and sends no prompt. It starts the adapter and can install it on first use.

```sh
taube surfaces claude --models --cwd "/path/to/worktree"
```

The output has one entry in the usual `targets` array. Without a target name, Taube probes the locally detected and configured targets, plus the Codex, Claude and Grok registry aliases when available. For example, if you have OpenCode installed, `taube surfaces opencode --models` shows its models.

- `modelIds` lists the IDs the adapter advertised. An empty array means that it advertised an empty list.
- If `modelIds` is null, `modelError` says why. If the adapter exits before it opens a session, this field can show its exit status or signal. The other targets still return their results.
- `modeIds` lists the native session modes, when the adapter advertises them. Discovery doesn't test which filesystem or process restrictions a mode enforces.

[**Experimental**](remote-hosts.md#remote-hosts). To probe the adapter in a directory on one receiver, run `taube surfaces claude --models --cwd /srv/project --host NAME`. `taube hosts --json` shows which hosts are reachable and the last known authentication status of their adapters.

## Registry and installation

Taube knows many agents from the stable ACP registry, a public index with target names, descriptions, versions and distributions.

| You want to | Command |
| --- | --- |
| Browse the registry | `taube surfaces --registry`. Prints `version` and `agents`. |
| Install an npm adapter | `taube install TARGET npx` |
| Install a binary adapter | `taube install TARGET binary` |
| Use your own command | `taube registry add TARGET --argv CMD [ARGS...]` |
| Pin a registry entry for offline use | `taube registry add TARGET` |
| Remove your own entry or pin | `taube registry remove TARGET` |
| Dispatch without any download | `taube dispatch TARGET --installed-only` |

`taube adapters add` accepts the same arguments as `taube registry add`. An overlay entry is stored in `registry.json` and shows up in local discovery. See the [configured targets reference](cli.md#configured-targets) for the migration of a legacy config.

With `--installed-only`, Taube skips downloads, repairs and background updates. A known target without an eligible local launcher returns `target_not_installed`.

Taube 0.9.0 removes the bundled `agoragentic-acp` launcher. If you still need it, configure a trusted launcher explicitly in your user overlay.

### Which launcher Taube picks

A configured `argv` takes precedence. Otherwise Taube checks these in order: the worktree profile, the active install receipt, PATH, off-PATH user directories, then the available registry distribution. If you remove an overlay entry, an installed launcher stays active.

### Install an adapter

**npm.** On the first use of an npm distribution without a local launcher, Taube installs it into a versioned private directory and records the installation. `taube install TARGET npx` does the same ahead of time on POSIX. The package must be pinned to exactly the entry version. Taube checks the installed name, version and executable path, then starts that executable directly with the manifest arguments. A standard npm installation can run package lifecycle scripts. Windows runs the exact package through npx. There, configure an installed native executable or interpreter through literal argv instead of `taube install`.

**Python.** For a uvx distribution, Taube uses `uvx --from NAME==VERSION TOOL` from PATH.

**Binary.** Entries that offer only a binary need an explicit install, for example `taube install opencode binary`. Taube picks the binary for this machine. Linux uses the matching glibc or musl build. Taube downloads over HTTPS (loopback HTTP is allowed for local registries) and verifies the archive SHA-256 when provided.

- ZIP, tar.gz, tgz, tar.bz2 and tbz2 require Python 3.9+ on PATH as `python3`. Taube copies the single regular file named by `cmd` into private storage.
- A raw executable works when the URL basename matches the command basename.
- Adapters that need other files from the archive have to be configured manually.
- Downloads are limited to 512 MiB and extracted executables to 768 MiB.

Plain discovery reports these options through `availability` without starting a runner.

### Refresh the registry

Catalog lookups refresh the index when the cache is missing or at least one hour old. A refresh times out after three seconds. If it fails, Taube reuses any stale index and waits five minutes before it tries again. A refresh leaves registered versions and installed executables untouched.

Plain discovery and dispatch resolve targets from cached entries of any age and fill missing IDs from the bundled snapshot. Plain `surfaces` and `host-info` always use local or bundled data, even with a cold cache and network access.

If a refresh fails, the catalog lists a `warning`. The local listing uses `registryWarning` for local registry problems. Fetch warnings include a recognized cause code when available, such as `Fetch failed (ENOTFOUND).` If the catalog has a warning and no entries, `surfaces --registry` exits 1.

Set `TAUBE_OFFLINE=1` to skip refreshes or `TAUBE_REGISTRY_FILE` to use a local index. The public index is the [Stable ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json).

### How Taube detects installed agents

The local listing also uses the index to recognize executables that are already on PATH. Only absolute PATH directories participate. Detection reads files and never runs a candidate or package manager.

- **Platform binaries.** Taube checks the command basename in the manifest for this host. A dedicated ACP name such as `vendor-acp` can run directly. A general CLI needs a name that matches the registry ID, its leading component or the product name, plus a nonempty argument list in the manifest. For OpenCode the declared invocation is `opencode acp`. Shared runtimes and commands with arguments relative to the archive need an explicit launcher. A binary match on PATH identifies a launcher by name and arguments. Its version and publisher remain unverified.
- **npm.** Taube checks installed package metadata in standard global prefixes, local `node_modules/.bin` layouts and recognizable package symlinks. The package name and declared default bin must match the executable that PATH resolves.
- **Python.** Taube checks whether the installed distribution of the Python environment owns the executable of the same name in its wheel RECORD.
- **Ambiguous cases.** If the launcher is ambiguous, uses an unsupported shim or needs arguments the registry can't supply, configure its literal argv. `npx` or `uvx` on PATH alone doesn't show that an adapter is installed.

For an npm or Python match, `installedVersion` reports the local package version.

### Agents that need a bridge

Some agents don't speak ACP themselves and need a separate adapter, a bridge. For example, `pi` on your PATH can make `pi-acp` visible. Taube can install the pinned npm bridge on first use. When `PI_ACP_PI_COMMAND` is unset, Taube sets it for the bridge to the path of `pi` found on PATH.

In this case `detectedFrom.command` names the command Taube found, with `verified: false`. It describes the prerequisite, not the adapter. Check `availability` and `launcher.source` to see how Taube can start the adapter. If Taube finds `amp` and needs to install the binary bridge, `detectedFrom.installHint` shows `taube install amp-acp binary` on supported platforms. If Taube detects the bridge itself, that match takes precedence.

Taube reads the needed commands from the top-level `requires.commands` of the registry entry, or from `x-taube.requires.commands` if the top-level list is absent. In your own entry, use a nonempty list of unique executable basenames. The first one found on PATH counts.

### Shared and retired entries

If several registry entries claim one executable, Taube prefers the entry whose npm package or Python wheel owns the file. Among claims with the same ownership rank, it prefers an exact match between the executable name and the registry ID. If the top claims still tie, the executable stays unclaimed.

Entries marked `x-taube.retired`, such as `kimi` and `opencode-v2`, skip automatic launcher and prerequisite detection. You can still dispatch to them explicitly. Taube also honors their receipts and recorded launchers.

### Update an installed adapter

Taube checks eligible adapters in the background after launch, at most once a day per target. To check now, run `taube install --update codex` for one installed target or `taube install --update` for all. See the result under `installedVersion` in `taube surfaces`. A failed update leaves the current installation active. Follow-ups keep their recorded launcher when available.

A catalog pin disables both automatic and manual updates. To advance a pin deliberately, refresh the entry and install its selected distribution.

```sh
taube registry add codex-acp
taube install codex-acp npx
```

Use `taube registry remove codex-acp` to drop the pin and allow updates again.
