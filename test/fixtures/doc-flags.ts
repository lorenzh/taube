// Reads the flags a piece of documentation names and says which command each
// one belongs to. test/doc-flags.test.ts compares them with the CLI help.
import { commandHelp, renderHelp } from "../../src/cli.ts";
import { scanDoc } from "./doc-scan.ts";

// `--host` and friends are handled before the command runs, so no help text
// lists them. They work on these commands (src/cli.ts, `main`).
const remoteFlags = [
  "--host",
  "--host-label",
  "--host-wait-ms",
  "--repo",
  "--ref",
];
const remoteCommands = (key: string) =>
  key === "dispatch" || key === "surfaces" || key.startsWith("sessions ");

const flagToken = /(?<![\w-])(?:--[A-Za-z][\w-]*|-[hV](?![\w-]))/g;
// A standalone `taube` or `@losoft/taube[@VERSION]`. Names such as
// `taube-monitor`, `@losoft/taube/contract` and `plugins/taube/` do not match.
const mention =
  /(?<![\w@/.-])(?:@losoft\/taube(?:@[^\s`]+)?|taube)(?![\w/@-])(?!\.\w)/g;

export type FlagUse = {
  flag: string;
  // The `commandHelp` key whose help must list the flag, or undefined when
  // only some command has to accept it.
  command: string | undefined;
  // Offset of the flag in the text.
  index: number;
};

// The flags each command accepts: every flag in its rendered help, plus the
// remote flags where they apply.
export function acceptedFlags(): Map<string, Set<string>> {
  return new Map(
    Object.keys(commandHelp).map((key) => {
      const flags = new Set(
        renderHelp([commandHelp[key]]).match(flagToken) ?? [],
      );
      if (remoteCommands(key)) for (const flag of remoteFlags) flags.add(flag);
      return [key, flags];
    }),
  );
}

// The longest `commandHelp` key that starts the words, as in `taube sessions
// wait ID`. A bare `taube sessions` is `sessions list`.
export function commandKey(words: string[]): string | undefined {
  const keys = Object.keys(commandHelp)
    .map((key) => key.split(" "))
    .sort((a, b) => b.length - a.length);
  const found = keys.find((key) => key.every((word, i) => words[i] === word));
  if (found) return found.join(" ");
  return words[0] === "sessions" ? "sessions list" : undefined;
}

// Shell list and pipeline operators reset ownership, including after forwarding.
// Quoted and escaped operators and redirections stay in the same command.
const shellOperator =
  /'[^']*'|"(?:\\.|[^"\\])*"|\\.|[<>]&|&>>?|(&&|\|\||[;&|])/g;

export function flagUses(text: string): FlagUse[] {
  const uses: FlagUse[] = [];
  let from = 0;
  for (const match of text.matchAll(shellOperator)) {
    if (!match[1]) continue;
    uses.push(...commandFlagUses(text.slice(from, match.index), from));
    from = match.index + match[0].length;
  }
  uses.push(...commandFlagUses(text.slice(from), from));
  return uses;
}

// Within a shell command, a Taube mention owns flags up to the next mention
// or the start of forwarded arguments.
function commandFlagUses(text: string, offset: number): FlagUse[] {
  const starts = [...text.matchAll(mention)];
  const regions = [
    { from: 0, to: starts[0]?.index ?? text.length, command: undefined },
    ...starts.map((match, i) => {
      const from = match.index + match[0].length;
      const to = starts[i + 1]?.index ?? text.length;
      const words = text.slice(from, to).trim().split(/\s+/);
      return { from, to, command: commandKey(words) };
    }),
  ];
  const uses: FlagUse[] = [];
  for (const { from, to, command } of regions) {
    const region = text.slice(from, to);
    const checked = checkedPart(region);
    // A setup profile's JSON argv belongs to the configured tool.
    const argv =
      command === "config" && /^\s*config set setupProfiles\./.test(region)
        ? /"argv"\s*:\s*\[[^\]]*\]/.exec(checked)
        : null;
    for (const match of checked.matchAll(flagToken)) {
      const inArgv =
        argv &&
        match.index >= argv.index &&
        match.index < argv.index + argv[0].length;
      uses.push({
        flag: match[0],
        command: inArgv ? undefined : command,
        index: offset + from + match.index,
      });
    }
    if (command && checked.length < region.length) break;
  }
  return uses;
}

// Cuts the region where another tool's arguments start: after `--argv`
// (which stays) and at a bare `--`.
function checkedPart(region: string): string {
  const unquoted = region.replace(shellOperator, (token) =>
    "x".repeat(token.length),
  );
  const argv = /(?<![\w-])--argv(?![\w-])/.exec(unquoted);
  const bare = /(?<=\s)--(?=\s|$)/.exec(unquoted);
  let end = region.length;
  if (argv) end = Math.min(end, argv.index + argv[0].length);
  if (bare) end = Math.min(end, bare.index);
  return region.slice(0, end);
}

export type FlagProblem = { path: string; line: number; message: string };

// Checks every flag token of one file. `other` maps flags of other tools and
// placeholders to the reason they are fine; `used` collects commandless uses.
export function flagProblems(
  file: { path: string; text: string },
  other: Record<string, string>,
  used: Set<string> = new Set(),
): FlagProblem[] {
  const accepted = acceptedFlags();
  const union = new Set([...accepted.values()].flatMap((flags) => [...flags]));
  const { units, prose } = scanDoc(file.text);
  const uses = [
    ...units.flatMap(({ line, text }) =>
      flagUses(text).map((use) => ({ ...use, line })),
    ),
    ...prose.flatMap(({ line, text }) =>
      [...text.matchAll(flagToken)].map((match) => ({
        flag: match[0],
        command: undefined,
        index: match.index,
        line,
      })),
    ),
  ];
  return uses.flatMap(({ flag, command, line }) => {
    if (!command && Object.hasOwn(other, flag)) {
      used.add(flag);
      return [];
    }
    const flags = command ? accepted.get(command) : union;
    if (flags?.has(flag)) return [];
    const owner = command ? `taube ${command}` : "any taube command";
    return [
      {
        path: file.path,
        line,
        message: `${file.path}:${line}: ${flag} is not accepted by ${owner}.`,
      },
    ];
  });
}
