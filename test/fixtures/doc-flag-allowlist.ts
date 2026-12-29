// Flags that the docs name for other tools or as placeholders, per real path
// of the file and with the reason. test/doc-flags.test.ts fails on an entry
// that no flag of the file uses.
const refs = "plugins/taube/skills/taube-docs/references";
const skills = "plugins/taube/skills";
const npx = "an option of npx or npm";
const monitor = "a flag of taube-monitor";
const grok = "a flag of grok plugin install";

export const otherToolFlags: Record<string, Record<string, string>> = {
  "README.md": { "--trust": grok, "--demo": monitor, "--yes": npx },
  [`${skills}/taube-dispatch/SKILL.md`]: {
    "--ignore-scripts": "an option of bun install",
    "--yes": npx,
    "--test": "a flag of node inside an --allow pattern",
    "--require": "a flag of node inside an --allow pattern",
  },
  [`${skills}/taube-docs/SKILL.md`]: { "--yes": npx },
  [`${refs}/cli.md`]: {
    "--dry-run": "a git push option",
    "--porcelain": "a git push option",
    "--ignore-scripts": "an option of bun install",
    "--frozen-lockfile": "an option of bun install",
    "--yes": npx,
    "--demo": monitor,
    "--stdio": "an argument of a private adapter command",
    "--package": "an option of npx",
    "--from": "an option of uvx",
  },
  [`${refs}/discovery-notes.md`]: { "--from": "an option of uvx" },
  [`${refs}/getting-started.md`]: {
    "--trust": grok,
    "--demo": monitor,
    "--yes": npx,
  },
  [`${refs}/installation.md`]: {
    "--yes": npx,
    "--list": "an option of npx skills",
    "--skill": "an option of npx skills",
    "--agent": "an option of npx skills",
    "--allow-git": "an option of npm 12",
    "--prefix": "an option of npm",
    "--trust": grok,
  },
  [`${refs}/permissions.md`]: {
    "--test": "a flag of node inside an --allow pattern",
    "--require": "a flag of node inside an --allow pattern",
    "--token": "a placeholder in an example pattern",
  },
  [`${refs}/test-adapter.md`]: { "--scenario": "an option of taube-test-acp" },
  [`${refs}/troubleshooting.md`]: {
    "--FLAG": "a placeholder for any unknown option",
    "--yes": npx,
  },
  [`${refs}/workflow.md`]: { "--no-ff": "a flag of git merge" },
};
