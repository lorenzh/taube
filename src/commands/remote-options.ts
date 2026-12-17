// Parses remote arguments and separates the options forwarded to the receiver.
import { parseArgs } from "node:util";
import { rewriteWorktreeArgs } from "../worktree-args.ts";

const remoteFlags = ["host", "repo", "ref", "host-label", "host-wait-ms"];

function callerFileOption(name: string, command: string | undefined) {
  if (["result-file", "result-dir", "prompt-file"].includes(name)) return true;
  if (command === "answer") return name === "attach";
  return command === "attachment" && (name === "output" || name === "out");
}

export function remoteArgs(argv: string[]) {
  const strings = [
    ...remoteFlags,
    "output",
    "prompt",
    "prompt-file",
    "request-id",
    "session",
    "alias",
    "target",
    "cwd",
    "dispatcher",
    "model",
    "effort",
    "mode",
    "allow",
    "permission-mode",
    "caller-harness",
    "caller-session-id",
    "worktree",
    "worktree-base",
    "queue-timeout-ms",
    "result-file",
    "result-dir",
    "group",
    "id",
    "status",
    "timeout-ms",
    "exact-turn",
    "interrupt-timeout-ms",
    "older-than",
    "remove-worktree",
    "question-deadline",
    "question-id",
    "require-caller-tool",
    "require-tool",
    "choose",
    "text",
    "other",
    "comment",
    "attach",
  ];
  const { tokens, positionals } = parseArgs({
    args: rewriteWorktreeArgs(argv),
    allowPositionals: true,
    strict: false,
    tokens: true,
    options: {
      ...Object.fromEntries(
        strings.map((n) => [n, { type: "string", multiple: true }]),
      ),
      out: { type: "string", multiple: true, short: "o" },
      "until-question": { type: "boolean" },
      "include-attachments": { type: "boolean" },
      "include-result": { type: "boolean" },
      "include-response": { type: "boolean" },
      "include-final-response": { type: "boolean" },
    },
  });
  const subcommand = positionals[0];
  const values = new Map<string, string[]>(),
    remove = new Set<number>();
  const localOnly = new Set<number>();
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    values.set(t.name, [...(values.get(t.name) ?? []), t.value ?? ""]);
    const transportOption = remoteFlags.includes(t.name);
    const callerFile = callerFileOption(t.name, subcommand);
    if (!transportOption && !callerFile) continue;
    const indexes = transportOption ? remove : localOnly;
    indexes.add(t.index);
    if (!t.inlineValue && t.value !== undefined) indexes.add(t.index + 1);
  }
  const stripped = argv.filter((_, i) => !remove.has(i));
  const forwarded = argv.filter((_, i) => !remove.has(i) && !localOnly.has(i));
  const get = (k: string) => values.get(k)?.at(-1);
  return {
    get,
    values,
    args: stripped,
    forwarded,
    positionals,
  };
}
export type Parsed = ReturnType<typeof remoteArgs>;
