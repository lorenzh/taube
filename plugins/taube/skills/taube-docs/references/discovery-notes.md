# Surface discovery

`taube surfaces` lists local targets without starting an adapter. Each entry shows the registry launcher name or configured executable in `launcher.command`. The `launcher.onPath` field reports whether that executable is on `PATH`.

The `name` field shows the registry name or falls back to the target ID. If a target has a registry ID, `registryId` shows it even when you use an alias. Use `--full` if you read `targets[].registry`.

The `launcher.source` field shows how dispatch selects its launcher for the directory.

| Source | Meaning |
| --- | --- |
| `user-config` | Dispatch uses the configured target’s literal argument array from the user registry overlay or legacy `config.json`. |
| `worktree-override` | Dispatch uses the target's `argv` from the local `.acpxrc.json`. Discovery shows the configured executable, even if it is missing. Discovery keeps its arguments and environment private. |
| `path` | Dispatch uses the matching executable found on `PATH` or in an off-PATH user directory. |
| `registry-install` | Dispatch uses the active private install selected by `taube install`. |
| `managed` | Dispatch runs the pinned npm bin from Taube’s managed installation. |
| `npx` | Dispatch runs the registry npm package through npx on Windows. |
| `uvx` | Dispatch runs the pinned Python tool through uvx. |
| `unavailable` | Dispatch could not resolve a launcher. Check the launcher installation and the local `.acpxrc.json`. |

`availability: "installed"` means Taube selected a local launcher. An explicit worktree override can name a missing executable. Check `modelError` after a model probe. Resolution errors happen before dispatch registers a session. A launcher that resolves and then fails to spawn can leave a failed record.

The `authenticated` and `checkedAt` fields report the cached authentication check.

To probe only Claude for a worktree, run this command.

```sh
taube surfaces claude --models --cwd "/path/to/worktree"
```

The output contains one entry in the usual `targets` array. Omit the target name to probe the locally detected and configured targets, plus the Codex, Claude and Grok registry aliases when available. Each probe opens an ACP session in the specified directory and sends no prompt.

`modelIds` lists the IDs the adapter advertised. An empty array means the adapter advertised an empty list. A null value comes with a `modelError` that explains why the list is unavailable.

When the adapter advertises native modes, `modeIds` lists their IDs. Discovery does not test which filesystem or process restrictions a mode enforces.

## Registry and installation

`taube surfaces --registry` prints only catalog metadata. The stable ACP index supplies target names, descriptions, versions and distributions. Taube caches the validated index under its home. The first registry read after one hour refreshes it. Refresh requests time out after three seconds. A failed refresh serves the previous valid index with a warning and leaves its timestamp intact for the next attempt. Catalog refreshes leave registered versions and installed executables untouched. Set `TAUBE_OFFLINE=1` to skip index refreshes or `TAUBE_REGISTRY_FILE` to use a local index exclusively. [Stable ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)

Local listing also uses the stable index to recognize executables already on PATH. Only absolute PATH directories participate. Detection reads files and never runs a candidate or package manager.

- For platform binaries, Taube checks the host manifest's command basename. A dedicated ACP name such as `vendor-acp` can run directly. A general CLI needs a name matching the registry ID, its leading component, or the product name, plus a nonempty manifest argument list. Shared runtimes and commands requiring archive-relative arguments need an explicit launcher. For OpenCode the declared invocation is `opencode acp`. A binary PATH match identifies a launcher by name and arguments. Its version and publisher remain unverified.
- For npm, Taube checks installed package metadata in standard global prefixes, local `node_modules/.bin` layouts and recognizable package symlinks. The package name and declared default bin must match the executable that PATH resolves. For uvx packages, Taube checks whether the Python environment's installed distribution owns the same-named executable in its wheel RECORD. For either match, `installedVersion` reports the local package version.
- When the launcher is ambiguous, uses an unsupported shim, or needs arguments the registry cannot supply, configure its literal argv. Having `npx` or `uvx` on PATH alone supplies no evidence that an adapter is installed.

Taube uses `x-taube.requires.commands` to discover a target from the CLI that its bridge needs. The list must contain unique executable basenames. It must contain at least one name. If the registry entry supplies top-level `requires.commands`, Taube uses that list first.

If Taube finds a bridge on PATH, that bridge takes precedence over a prerequisite match. Otherwise the first prerequisite command found on PATH appears in `detectedFrom.command` with `verified: false`. Taube uses its usual launcher rules. For example, `pi` makes `pi-acp` visible and dispatch can start the pinned bridge. If only `amp` is present, `detectedFrom.installHint` shows `taube install amp-acp binary` on supported platforms.

If registry entries share an executable, Taube prefers the entry whose npm package or Python wheel owns the file. An exact registry ID match breaks a tie in ownership. Entries marked `x-taube.retired`, such as `kimi` and `opencode-v2`, skip automatic PATH claims. Explicit dispatch can still use those entries. Taube also honors their receipts and recorded launchers.

Use `taube registry add TARGET` to pin a catalog entry and include it in local discovery. Use `taube registry add TARGET --argv CMD [ARGS...]` for a local launcher. `taube adapters add` accepts the same arguments. Use `taube registry remove TARGET` to remove the user overlay entry. See the [configured targets reference](cli.md#configured-targets) for legacy config migration.

Use `taube install TARGET npx` on POSIX to install the exact manifest package with npm into a private directory. The package must contain an exact pin matching the entry version. Taube checks the installed name, version and executable path, then invokes that executable directly with the manifest arguments. Standard npm installation can run package lifecycle scripts. On Windows configure an installed native executable or interpreter through literal argv.

Use `taube install TARGET binary` for a host-matching binary. Linux uses the matching glibc or musl build. Taube downloads over HTTPS (loopback HTTP is allowed for local registries) and verifies the archive SHA-256 when provided. ZIP, tar.gz, tgz, tar.bz2 and tbz2 require Python 3.9+ on PATH as `python3`. Taube copies the single regular file named by `cmd` into private storage. A raw executable is supported when the URL basename matches the command basename. Configure adapters that need archive sidecar files manually. Downloads are limited to 512 MiB and extracted executables to 768 MiB.

For a uvx distribution, Taube uses `uvx --from NAME==VERSION TOOL` from PATH. On the first use of an npm distribution without a local launcher, Taube installs it into a versioned private directory and records the installation. Windows runs the exact package through npx. Plain discovery reports these options through `availability` without starting a runner. Binary-only entries require an explicit install.

A configured `argv` takes precedence. Taube otherwise checks the worktree profile, active install receipt, PATH, off-PATH user directories, then the available registry distribution. Repeat `registry add` to refresh a pin and run `install` to select a new active executable. A follow-up uses its recorded launcher when available. Older session records follow the same launcher resolution as a new dispatch.
