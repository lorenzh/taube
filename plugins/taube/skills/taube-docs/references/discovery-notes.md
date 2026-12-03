# Surface discovery

`taube surfaces` lists local targets without starting an adapter. Each entry shows the registry or legacy launcher name or configured executable in `launcher.command`. The `launcher.onPath` field reports whether that executable is on `PATH`.

The `launcher.source` field shows how dispatch selects its launcher for the directory.

| Source | Meaning |
| --- | --- |
| `user-config` | Dispatch uses the configured target’s literal argument array from the Taube home config.json. |
| `worktree-override` | Dispatch uses the target's `argv` from the local `.acpxrc.json`. Discovery keeps the command arguments and environment private. |
| `path` | Dispatch uses the matching executable found on `PATH`. |
| `registry-install` | Dispatch uses the active private install selected by `taube install`. |
| `pinned-npx` | Dispatch uses the deployed npm pin for the original `codex` or `claude` target. |
| `unavailable` | Dispatch could not resolve a launcher. Check the launcher installation and the local `.acpxrc.json`. |

Launcher selection alone cannot confirm that an adapter will start. The `authenticated` and `checkedAt` fields report the cached authentication check.

To probe only Claude for a worktree, run this command.

```sh
taube surfaces claude --models --cwd "/path/to/worktree"
```

The output contains one entry in the usual `targets` array. Omit the target name to probe the locally detected, registered, configured and legacy targets. Each probe opens an ACP session in the specified directory and sends no prompt.

`modelIds` lists the IDs the adapter advertised. An empty array means the adapter advertised an empty list. A null value comes with a `modelError` that explains why the list is unavailable.

When the adapter advertises native modes, `modeIds` lists their IDs. Discovery does not test which filesystem or process restrictions a mode enforces.

## Registry and installation

`taube surfaces --registry` prints only catalog metadata. The stable ACP index supplies target names, descriptions, versions and distributions. Taube caches the validated index under its home. The first registry read after one hour refreshes it. Refresh requests time out after three seconds. A failed refresh serves the previous valid index with a warning and leaves its timestamp intact for the next attempt. Catalog refreshes leave registered versions and installed executables untouched. Set `TAUBE_OFFLINE=1` to skip index refreshes or `TAUBE_REGISTRY_FILE` to use a local index exclusively. [Stable ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)

Local listing also uses the stable index to recognize executables already on PATH. Only absolute PATH directories participate. Detection reads files and never runs a candidate or package manager.

- For platform binaries, Taube checks the host manifest's command basename. A dedicated ACP name such as `vendor-acp` can run directly. A general CLI needs a name matching the registry ID, its leading component, or the product name, plus a nonempty manifest argument list. Shared runtimes and commands requiring archive-relative arguments need an explicit launcher. For OpenCode the declared invocation is `opencode acp`. A binary PATH match identifies a launcher by name and arguments. Its version and publisher remain unverified.
- For npm, Taube checks installed package metadata in standard global prefixes, local `node_modules/.bin` layouts and recognizable package symlinks. The package name and declared default bin must match the executable that PATH resolves. For uvx packages, Taube checks whether the Python environment's installed distribution owns the same-named executable in its wheel RECORD. For either match, `installedVersion` reports the local package version.
- When the launcher is ambiguous, uses an unsupported shim, or needs arguments the registry cannot supply, configure its literal argv. Having `npx` or `uvx` on PATH alone supplies no evidence that an adapter is installed.

Use `taube adapters add TARGET` to save one catalog entry, including its version and launcher metadata, under the Taube home. Registration can precede installation. Local discovery, model probes, dispatch and resume use that snapshot offline. A successful direct install also registers the selected entry. To select a newer catalog version, repeat `adapters add`. A changed version or distribution requires a fresh install to use a private executable. A matching executable on PATH can be used immediately.

Use `taube install TARGET npx` on POSIX to install the exact manifest package with npm into a private directory. The package must contain an exact pin matching the entry version. Taube checks the installed name, version and executable path, then invokes that executable directly with the manifest arguments. Standard npm installation can run package lifecycle scripts. On Windows configure an installed native executable or interpreter through literal argv.

Use `taube install TARGET binary` for a host-matching binary. Linux uses the matching glibc or musl build. Taube downloads over HTTPS (loopback HTTP is allowed for local registries) and verifies the archive SHA-256 when provided. ZIP, tar.gz, tgz, tar.bz2 and tbz2 require Python 3.9+ on PATH as `python3`. Taube copies the single regular file named by `cmd` into private storage. A raw executable is supported when the URL basename matches the command basename. Configure adapters that need archive sidecar files manually. Downloads are limited to 512 MiB and extracted executables to 768 MiB.

For a uvx distribution, use the manifest package and version to install the tool with uv, then supply its executable and arguments in `config.json`. A recognized Python tool installation can use its manifest arguments directly. Manifest arguments and environment values are literal strings.

Resolution checks user configuration, the worktree profile, the active Taube install, then PATH. Installed packages stay at the selected version across catalog refreshes. After changing the registered version, repeat the install command to activate its executable. The switch is atomic and keeps previous installation directories under the Taube home. An existing PATH launcher is user-managed and can differ from the catalog version.

The original `codex` and `claude` dispatch IDs retain their pinned npx fallback when there is no local launcher or registration. Resuming a session recorded with one of those IDs resolves the same launcher. A registration takes precedence even when its executable is missing. Plain listing reports `pinned-npx` without executing it. Model probes skip this fallback and report how to install an adapter for discovery. Registry IDs such as `codex-acp` require a local launcher or explicit installation.
