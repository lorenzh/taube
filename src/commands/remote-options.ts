import { parseArgs } from "node:util";
import { rewriteWorktreeArgs } from "../worktree-args.ts";

const remoteFlags = ["host", "repo", "ref", "host-label", "host-wait-ms"];
export function parseRemoteOptions(argv: string[]) {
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
      "connected-only": { type: "boolean", multiple: true },
    },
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
    const callerFile = ["result-file", "result-dir", "prompt-file"].includes(
      t.name,
    );
    if (!transportOption && !callerFile) continue;
    const indexes = transportOption ? remove : localOnly;
    indexes.add(t.index);
    if (!t.inlineValue && t.name !== "connected-only") indexes.add(t.index + 1);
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
export type RemoteOptions = ReturnType<typeof parseRemoteOptions>;
