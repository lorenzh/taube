# Surface discovery

Use `taube surfaces --host local` to list local targets without starting an adapter or contacting SSH hosts. Plain `taube surfaces` keeps `targets[]` local and reports configured destinations separately in `hosts[]`. It probes approved open connections and hosts whose policy permits fresh connections. For [remote discovery](remote-hosts.md#inspect-hosts-and-adapters), use `taube surfaces --host NAME` for one destination or `taube surfaces --all-hosts` for every configured host. The latter accepts `--full` and cannot be combined with `--models`, `--caller`, `--registry` or `--host`.

Each local entry shows the registry launcher name or configured executable in `launcher.command`. The `launcher.onPath` field reports whether that executable is on `PATH`.

The `name` field shows the registry name or falls back to the target ID. If a target has a registry ID, `registryId` shows it even when you use an alias. Starting in 0.4.0, use `--full` to include `targets[].registry` for targets with a registry entry. This flag also works with `--models`.

The `launcher.source` field shows how dispatch selects its launcher for the directory.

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

`availability: "installed"` means Taube selected a local launcher. A missing worktree command stays visible with source `unavailable` and a diagnostic. Taube never silently substitutes another launcher. Check `modelError` after a model probe. Resolution errors happen before dispatch registers a session. A launcher that resolves and then fails to spawn can leave a failed record.

The `authenticated` and `checkedAt` fields report the cached authentication check.

## Configure a local launcher

For a registry target, put `.acpxrc.json` directly in the working directory. For example, replace the path below with the trusted Grok executable and save the file in the directory you will pass to `--cwd`.

```json
{
  "agents": {
    "grok-build": { "argv": ["/path/to/grok", "agent", "stdio"] }
  }
}
```

An explicit user-configured `argv` takes priority in an ordinary local checkout. Otherwise Taube tries the ID you typed, each `x-taube.profiles` key in order, then the registry ID. The first matching entry must contain only `argv`. Taube starts its first element directly and passes the remaining strings literally, without shell expansion.

Review the executable and arguments before a model probe, authentication check or dispatch. Each can execute project code with your account’s privileges. In a [managed checkout](remote-hosts.md#choose-a-checkout) the project launcher requires separate approval. From the trusted directory run `taube surfaces --host local` and check that the launcher source is `worktree-override`. Then try `taube surfaces grok-build --models --cwd "$PWD"`.

## Probe models and modes

To probe only Claude for a worktree, run this command.

```sh
taube surfaces claude --models --cwd "/path/to/worktree"
```

The output contains one entry in the usual `targets` array. Omit the target name to probe the locally detected and configured targets, plus the Codex, Claude and Grok registry aliases when available. Each probe opens an ACP session in the specified directory and sends no prompt.

`modelIds` lists the IDs the adapter advertised. An empty array means the adapter advertised an empty list. A null value comes with a `modelError` that explains why the list is unavailable. If the adapter exits before it opens a session, this field can show its exit status or signal. The probe still returns the other targets' results.

When the adapter advertises native session modes, `modeIds` lists their IDs. Discovery does not test which filesystem or process restrictions a session mode enforces.

For example, if you have OpenCode installed, run `taube surfaces opencode --models` to see which models it reports.

[**Experimental**](remote-hosts.md#remote-hosts). To probe the adapter in a directory on one receiver, run `taube surfaces claude --models --cwd /srv/project --host NAME`. `taube hosts --json` shows which hosts are reachable and the last known authentication status of their adapters.

## Registry and installation

To start a job using only an existing adapter, run `taube dispatch TARGET --installed-only`. Taube skips downloads, repairs and background updates. A known target with no eligible local launcher returns `target_not_installed`.

`taube surfaces --registry` prints the stable ACP index as `version` and `agents`. The index supplies target names, descriptions, versions and distributions. Taube caches the validated index under its home. Catalog lookups refresh the index when the cache is missing or at least one hour old. Refresh requests time out after three seconds. After a failed refresh, Taube reuses any stale index and waits five minutes before trying again. Catalog refreshes leave registered versions and installed executables untouched.

Plain discovery and dispatch resolve targets from cached entries of any age and fill missing IDs from the bundled snapshot. Taube 0.9.0 removes the bundled `agoragentic-acp` launcher. If you still need it, configure a trusted launcher explicitly in your user overlay.

On refresh failure, the catalog lists a `warning`. The local listing uses `registryWarning` for local registry problems. Fetch warnings include a recognized cause code when available, such as `Fetch failed (ENOTFOUND).` If the catalog has a warning and no entries, `surfaces --registry` exits 1. Set `TAUBE_OFFLINE=1` to skip refreshes or `TAUBE_REGISTRY_FILE` to use a local index. Plain `surfaces` and `host-info` always use local or bundled data, even with a cold cache and network access. [Stable ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)

Local listing also uses the stable index to recognize executables already on PATH. Only absolute PATH directories participate. Detection reads files and never runs a candidate or package manager.

- For platform binaries, Taube checks the host manifest's command basename. A dedicated ACP name such as `vendor-acp` can run directly. A general CLI needs a name matching the registry ID, its leading component, or the product name, plus a nonempty manifest argument list. Shared runtimes and commands requiring archive-relative arguments need an explicit launcher. For OpenCode the declared invocation is `opencode acp`. A binary PATH match identifies a launcher by name and arguments. Its version and publisher remain unverified.
- For npm, Taube checks installed package metadata in standard global prefixes, local `node_modules/.bin` layouts and recognizable package symlinks. The package name and declared default bin must match the executable that PATH resolves. For uvx packages, Taube checks whether the Python environment's installed distribution owns the same-named executable in its wheel RECORD. For either match, `installedVersion` reports the local package version.
- When the launcher is ambiguous, uses an unsupported shim, or needs arguments the registry cannot supply, configure its literal argv. Having `npx` or `uvx` on PATH alone supplies no evidence that an adapter is installed.

Taube can discover a target from a command its bridge needs. It reads the registry entry's top-level `requires.commands`, or `x-taube.requires.commands` if the top-level list is absent. Use a nonempty list of unique executable basenames.

If Taube detects the bridge itself, that match takes precedence. Otherwise the first prerequisite found on PATH appears in `detectedFrom.command` with `verified: false`. This field describes the prerequisite. Check `availability` and `launcher.source` to see how Taube can start the adapter.

For example, `pi` can make `pi-acp` visible. Taube can install the pinned npm bridge on first use. When `PI_ACP_PI_COMMAND` is unset, Taube sets it for the bridge to the path of `pi` found on PATH. If Taube finds `amp` and needs to install the binary bridge, `detectedFrom.installHint` shows `taube install amp-acp binary` on supported platforms.

If registry entries share an executable, Taube prefers the entry whose npm package or Python wheel owns the file. Among claims with the same ownership rank, Taube prefers an exact match between the executable name and registry ID. If the top claims still tie, Taube leaves the executable unclaimed. Entries marked `x-taube.retired`, such as `kimi` and `opencode-v2`, skip automatic launcher and prerequisite detection. Explicit dispatch can still use those entries. Taube also honors their receipts and recorded launchers.

Use `taube registry add TARGET` to pin a catalog entry in `registry.json` for offline use and include it in local discovery. Use `taube registry add TARGET --argv CMD [ARGS...]` for a local launcher. `taube adapters add` accepts the same arguments. Use `taube registry remove TARGET` to remove the user overlay entry. See the [configured targets reference](cli.md#configured-targets) for legacy config migration.

Use `taube install TARGET npx` on POSIX to install the exact manifest package with npm into a private directory. The package must contain an exact pin matching the entry version. Taube checks the installed name, version and executable path, then invokes that executable directly with the manifest arguments. Standard npm installation can run package lifecycle scripts. On Windows configure an installed native executable or interpreter through literal argv.

Use `taube install TARGET binary` for a host-matching binary. For example, run `taube install opencode binary`. Linux uses the matching glibc or musl build. Taube downloads over HTTPS (loopback HTTP is allowed for local registries) and verifies the archive SHA-256 when provided. ZIP, tar.gz, tgz, tar.bz2 and tbz2 require Python 3.9+ on PATH as `python3`. Taube copies the single regular file named by `cmd` into private storage. A raw executable is supported when the URL basename matches the command basename. Configure adapters that need archive sidecar files manually. Downloads are limited to 512 MiB and extracted executables to 768 MiB.

For a uvx distribution, Taube uses `uvx --from NAME==VERSION TOOL` from PATH. On the first use of an npm distribution without a local launcher, Taube installs it into a versioned private directory and records the installation. Windows runs the exact package through npx. Plain discovery reports these options through `availability` without starting a runner. Binary-only entries require an explicit install.

A configured `argv` takes precedence. Taube otherwise checks the worktree profile, active install receipt, PATH, off-PATH user directories, then the available registry distribution. Removing the overlay leaves an installed launcher active.

### Update an installed adapter

Taube checks eligible adapters in the background at most once a day per target after launch. To check now, run `taube install --update codex` for one installed target or `taube install --update` for all. Check `installedVersion` in `taube surfaces`. A failed update leaves the current installation active. Follow-ups keep their recorded launcher when available.

A catalog pin disables both automatic and manual updates. To advance a pin deliberately, refresh the entry and install its selected distribution.

```sh
taube registry add codex-acp
taube install codex-acp npx
```

Use `taube registry remove codex-acp` to drop the pin and allow updates again.
