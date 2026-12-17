import { inheritedTestVars } from "./inherited-env.ts";

// `bun test` preload (bunfig.toml): the suite runs inside Claude Code, Codex or
// Grok as often as in a plain shell, and dozens of test files spread
// `process.env` into a spawned CLI. Dropping the inherited variables once here
// keeps every such spawn free of the parent session's caller and color
// settings. Test files that build a child environment themselves still use
// `noCaller` from `./caller-env.ts` to state that intent.
for (const name of inheritedTestVars) delete process.env[name];
