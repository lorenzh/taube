// Finds the output fields that the skills and guides name next to a command
// and checks them against test/fixtures/output-fields.ts.
import { commandHelp } from "../../src/cli.ts";
import { sentences } from "./doc-scan.ts";
import { type OutputFields, outputFields } from "./output-fields.ts";

// A camelCase or dotted name such as `effortOption` or `launcher.onPath`. A
// plain lowercase word cannot be told from a field, so such a name (`status`,
// `adapter`) is not checked.
const fieldName =
  /^(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[a-z][A-Za-z]*(?:\.[a-z][A-Za-z]*)+)$/;
// File names look like dotted names.
const fileName = /\.(?:json|md|ts|js|mjs|cjs|sh|ndjson|txt|yml|yaml|toml)$/;

const keys = Object.keys(commandHelp)
  .map((key) => key.split(" "))
  .sort((a, b) => b.length - a.length);

// The command a code span names: `taube sessions wait ID`, `sessions wait` or
// `dispatch`. A bare `sessions` is also a field of `sessions watch`, so it
// names `sessions list` only after `taube`.
function namedCommand(code: string): string | undefined {
  const prefixed =
    /^(?:npx\s+(?:--yes\s+)?)?(?:@losoft\/taube(?:@\S+)?|taube)\s+/;
  const words = code.replace(prefixed, "").split(/\s+/);
  const found = keys.find((key) => key.every((word, i) => words[i] === word));
  if (found) return found.join(" ");
  return words[0] === "sessions" && prefixed.test(code)
    ? "sessions list"
    : undefined;
}

export type FieldProblem = { line: number; message: string };
type Span = { line: number; text: string };

// A name matches a listed path exactly, or a nested field by its last part:
// the guides write `firstOutputAt` for `timing.firstOutputAt`.
function allowed(command: string, field: string, table: OutputFields) {
  return table[command]?.some((entry) =>
    entry.fields.some((path) => path === field || path.endsWith(`.${field}`)),
  );
}

// The commands a sentence speaks about: those it names, otherwise the nearest
// one before it. `--models` turns `surfaces` into `surfaces --models`.
function sentenceCommands(spans: Span[], named: string[], nearest: string[]) {
  const models = spans.some((s) => s.text.split(/\s+/).includes("--models"));
  return (named.length ? named : nearest).map((cmd) =>
    models && cmd === "surfaces" ? "surfaces --models" : cmd,
  );
}

function checkSentence(
  spans: Span[],
  commands: string[],
  table: OutputFields,
): FieldProblem[] {
  if (!commands.some((command) => command in table)) return [];
  const owners = commands.map((c) => `taube ${c}`).join(" or ");
  return spans
    .filter(({ text }) => fieldName.test(text) && !fileName.test(text))
    .filter(({ text }) => !commands.some((c) => allowed(c, text, table)))
    .map(({ line, text }) => ({
      line,
      message: `${line}: \`${text}\` is not an output field of ${owners}. Add it to test/fixtures/output-fields.ts.`,
    }));
}

// Checks the fields named in one file. A field belongs to the commands its
// sentence names. A sentence that names none uses the nearest command before
// it in its paragraph.
export function fieldProblems(
  text: string,
  table: OutputFields = outputFields,
): FieldProblem[] {
  return sentences(text).flatMap((paragraph) => {
    let nearest: string[] = [];
    return paragraph.flatMap(({ spans }) => {
      const named = [
        ...new Set(spans.flatMap((s) => namedCommand(s.text) ?? [])),
      ];
      const commands = sentenceCommands(spans, named, nearest);
      nearest = commands;
      return checkSentence(spans, commands, table);
    });
  });
}
