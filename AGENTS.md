# Taube repository instructions

Taube provides native plugins for Codex, Claude Code and Grok. The plugins use the `acpx` CLI to run coding agents.

- Use the native plugin format for each host.
- Use the pinned `acpx` CLI for agent calls.
- Write TypeScript. Use Bun to install dependencies, build and run tests.
- Run `bun run check` for Biome and TypeScript checks.
