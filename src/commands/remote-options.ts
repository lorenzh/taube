import { parseArgs } from "node:util";
import { rewriteWorktreeArgs } from "../worktree-args.ts";

const remoteFlags = [
  "host",
  "repo-local",
  "repo",
  "ref",
  "host-label",
  "host-wait-ms",
];
function callerFileOption(name: string, command: string | undefined) {
  if (["result-file", "result-dir", "prompt-file"].includes(name)) return true;
  if (command === "answer") return name === "attach";
  return command === "attachment" && (name === "output" || name === "out");
}

// Every option the CLI forwards or consumes here. A value option is repeatable
// so that the last one wins the same way the receiver's own parser decides.
function remoteOptionSchema() {
  const strings = [
    ...remoteFlags,
    "master-generation",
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
    "session-mode",
    "mode",
    "allow",
    "permission-mode",
    "caller-harness",
    "caller-session-id",
    "worktree",
    "setup",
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
    "mcp-server",
    "require-caller-tool",
    "require-tool",
    "choose",
    "text",
    "other",
    "comment",
    "attach",
  ];
  return {
    ...Object.fromEntries(
      strings.map((n) => [n, { type: "string", multiple: true } as const]),
    ),
    out: { type: "string", multiple: true, short: "o" } as const,
    "allow-project-launcher": { type: "boolean" } as const,
    "connected-only": { type: "boolean", multiple: true } as const,
    "until-question": { type: "boolean" } as const,
    "include-attachments": { type: "boolean" } as const,
    "include-result": { type: "boolean" } as const,
    "include-response": { type: "boolean" } as const,
    "include-final-response": { type: "boolean" } as const,
  };
}

// The receiver takes its target from argv[0]. A consent switch before
// that target must also reach an older receiver as an option it will reject.
function targetFirst(
  argv: string[],
  index: number | undefined,
  consent: boolean,
) {
  const order = argv.map((_, i) => i);
  if (
    consent &&
    index !== undefined &&
    index > 0 &&
    !argv[index].startsWith("-")
  ) {
    order.splice(index, 1);
    order.unshift(index);
  }
  return order;
}

export function parseRemoteOptions(argv: string[]) {
  const { tokens, positionals } = parseArgs({
    args: rewriteWorktreeArgs(argv),
    allowPositionals: true,
    strict: false,
    tokens: true,
    options: remoteOptionSchema(),
  });
  if (
    tokens.some(
      (token) =>
        token.kind === "option" &&
        token.name === "connected-only" &&
        token.inlineValue,
    )
  )
    throw new Error("--connected-only takes no value");
  const subcommand = positionals[0];
  const values = new Map<string, string[]>(),
    remove = new Set<number>();
  const localOnly = new Set<number>();
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    values.set(t.name, [...(values.get(t.name) ?? []), t.value ?? ""]);
    const transportOption =
      remoteFlags.includes(t.name) ||
      t.name === "connected-only" ||
      t.name === "master-generation";
    const callerFile = callerFileOption(t.name, subcommand);
    if (!transportOption && !callerFile) continue;
    const indexes = transportOption ? remove : localOnly;
    indexes.add(t.index);
    if (!t.inlineValue && t.value !== undefined) indexes.add(t.index + 1);
  }
  const target = tokens.find((t) => t.kind === "positional")?.index;
  const order = targetFirst(
    argv,
    target,
    ["allow-project-launcher", "setup", "repo-local"].some((key) =>
      values.has(key),
    ),
  ).filter((i) => !remove.has(i));
  const stripped = order.map((i) => argv[i]);
  const forwarded = order.filter((i) => !localOnly.has(i)).map((i) => argv[i]);
  const get = (k: string) => values.get(k)?.at(-1);
  return {
    get,
    values,
    args: stripped,
    forwarded,
    positionals,
  };
}
export type RemoteOptions = ReturnType<typeof parseRemoteOptions>;
