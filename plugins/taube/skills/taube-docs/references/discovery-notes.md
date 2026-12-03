# Surface discovery

`taube surfaces` lists targets without starting an adapter. Each entry shows the built-in launcher name or configured executable in `launcher.command`. The `launcher.onPath` field reports whether that executable is on `PATH`.

The `launcher.source` field shows how dispatch selects its launcher for the directory.

| Source | Meaning |
| --- | --- |
| `user-config` | Dispatch uses the configured target’s literal argument array from the Taube home config.json. |
| `worktree-override` | Dispatch uses the target's `argv` from the local `.acpxrc.json`. Discovery keeps the command arguments and environment private. |
| `path` | Dispatch uses the built-in executable found on `PATH`. |
| `pinned-npx` | Dispatch uses `npx` to run the pinned adapter package. |
| `unavailable` | Dispatch could not resolve a launcher. Check the launcher installation and the local `.acpxrc.json`. |

Launcher selection alone cannot confirm that an adapter will start. The `authenticated` and `checkedAt` fields report the cached authentication check.

To probe only Claude for a worktree, run this command.

```sh
taube surfaces claude --models --cwd "/path/to/worktree"
```

The output contains one entry in the usual `targets` array. Omit the target name to probe all targets. Each probe opens an ACP session in the specified directory and sends no prompt.

`modelIds` lists the IDs the adapter advertised. An empty array means the adapter advertised an empty list. A null value comes with a `modelError` that explains why the list is unavailable.

When the adapter advertises native modes, `modeIds` lists their IDs. Discovery does not test which filesystem or process restrictions a mode enforces.
