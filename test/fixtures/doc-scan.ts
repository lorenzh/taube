// Finds the Markdown files whose claims the doc tests check against the code,
// and splits them into the units those tests read: inline code spans, shell
// commands of code blocks and prose.
import { readdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "../..");

export type DocFile = { path: string; text: string };

function markdownBelow(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return markdownBelow(path);
      return entry.name.endsWith(".md") ? [path] : [];
    },
  );
}

// The skills, the README and the user guides. docs/*.md are symlinks into the
// skill references, so files dedupe by real path and carry that path. The
// development documents describe the repository and stay out.
export async function docFiles(): Promise<DocFile[]> {
  const guides = readdirSync(join(root, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`);
  const paths = new Set(
    [...markdownBelow("plugins/taube/skills"), "README.md", ...guides].map(
      (path) => relative(root, realpathSync(join(root, path))),
    ),
  );
  return Promise.all(
    [...paths].sort().map(async (path) => ({
      path,
      text: await Bun.file(join(root, path)).text(),
    })),
  );
}

// A piece of text with the 1-based line it starts on.
export type Unit = { line: number; text: string };

export type Scan = {
  // Inline code spans and the commands of code blocks. A command is a line
  // with its `\` continuations.
  units: Unit[];
  // Every line outside code blocks with its inline code spans blanked.
  prose: Unit[];
};

const fence = /^\s*(?:```|~~~)/;
const span = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;

export function scanDoc(text: string): Scan {
  const units: Unit[] = [];
  const prose: Unit[] = [];
  let inBlock = false;
  let command: Unit | undefined;
  text.split("\n").forEach((raw, index) => {
    const line = index + 1;
    if (fence.test(raw)) {
      inBlock = !inBlock;
      command = undefined;
      return;
    }
    if (inBlock) {
      const continued = raw.endsWith("\\");
      const piece = continued ? raw.slice(0, -1) : raw;
      if (command) command.text += ` ${piece.trim()}`;
      else {
        command = { line, text: piece };
        units.push(command);
      }
      if (!continued) command = undefined;
      return;
    }
    for (const match of raw.matchAll(span))
      units.push({ line, text: match[2] });
    prose.push({
      line,
      text: raw.replace(span, (all) => " ".repeat(all.length)),
    });
  });
  return { units, prose };
}

// A sentence with the inline code spans it contains.
export type Sentence = { spans: Unit[] };

const listItem = /^\s*(?:[-*]|\d+\.)\s/;
// The end of a sentence, or the border of a table cell.
const boundary = /(?<=[.!?:])\s+(?=[A-Z`])|(?<!\\)\|/g;

// The paragraphs outside code blocks as lists of lines. Each list item and
// each table row is its own paragraph.
function paragraphs(text: string): Unit[][] {
  const found: Unit[][] = [];
  let current: Unit[] = [];
  let inBlock = false;
  const flush = () => {
    if (current.length) found.push(current);
    current = [];
  };
  text.split("\n").forEach((raw, index) => {
    if (fence.test(raw)) {
      inBlock = !inBlock;
      flush();
    } else if (!inBlock) {
      if (!raw.trim() || listItem.test(raw) || raw.startsWith("|")) flush();
      if (raw.trim()) current.push({ line: index + 1, text: raw });
      if (raw.startsWith("|")) flush();
    }
  });
  flush();
  return found;
}

// Splits a paragraph at the end of a sentence and at table cell borders,
// never inside a code span.
function splitSentences(lines: Unit[]): Sentence[] {
  let joined = "";
  const starts = lines.map(({ line, text }) => {
    const offset = joined.length;
    joined += `${text} `;
    return { offset, line };
  });
  const masked = joined.replace(span, (all) => "\u0000".repeat(all.length));
  const cuts = [...masked.matchAll(boundary)];
  const ranges = [0, ...cuts.flatMap((m) => [m.index, m.index + m[0].length])];
  ranges.push(joined.length);
  const result: Sentence[] = [];
  for (let i = 0; i < ranges.length; i += 2) {
    const spans = [...joined.slice(ranges[i], ranges[i + 1]).matchAll(span)];
    result.push({
      spans: spans.map((match) => ({
        line: (
          starts.findLast((s) => s.offset <= ranges[i] + match.index) ??
          starts[0]
        ).line,
        text: match[2],
      })),
    });
  }
  return result;
}

export function sentences(text: string): Sentence[][] {
  return paragraphs(text).map(splitSentences);
}
