# Startup measurements

Results of the startup work in issue #63. The [development guide](README.md#measuring-cli-startup) describes how to measure.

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

[Development guide](README.md) · [Architecture](architecture.md)
