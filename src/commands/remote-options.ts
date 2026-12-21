import { parseArgs } from "node:util";
import { permissionModeOptions } from "../permission.ts";
import { rewriteWorktreeArgs } from "../worktree-args.ts";
import { dispatchOptions, surfacesOptions } from "./forwarded-options.ts";
import { rejectRepeatedOptions } from "./parse-args.ts";
import { listOptions, sessionOptions } from "./session-options.ts";

const transportOptions = {
  host: { type: "string" },
  repo: { type: "string" },
  ref: { type: "string" },
  "host-label": { type: "string", multiple: true },
  "host-wait-ms": { type: "string" },
  "master-generation": { type: "string" },
  "connected-only": { type: "boolean" },
} as const;

function callerFileOption(name: string, command: string | undefined) {
  if (["result-file", "result-dir", "prompt-file"].includes(name)) return true;
  if (command === "answer") return name === "attach";
  return command === "attachment" && (name === "output" || name === "out");
}

const dispatch = dispatchOptions(permissionModeOptions);
// Transport flags can precede the subcommand. Collect every known option so
// its value cannot be mistaken for a subcommand, then use the selected schema.
const collector = {
  ...dispatch,
  ...surfacesOptions,
  ...Object.fromEntries(
    [...sessionOptions.values()].flatMap((options) => Object.entries(options)),
  ),
  ...transportOptions,
};

function destinationOptions(command: string, subcommand: string | undefined) {
  if (command === "dispatch") return dispatch;
  if (command === "surfaces") return surfacesOptions;
  return sessionOptions.get(subcommand ?? "list") ?? listOptions(false);
}

export function parseRemoteOptions(command: string, argv: string[]) {
  const { tokens, positionals } = parseArgs({
    args: rewriteWorktreeArgs(argv),
    allowPositionals: true,
    strict: false,
    tokens: true,
    options: collector,
  });
  const subcommand = positionals[0];
  rejectRepeatedOptions(tokens, {
    ...destinationOptions(command, subcommand),
    ...transportOptions,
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
    const transportOption = Object.hasOwn(transportOptions, t.name);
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
export type RemoteOptions = ReturnType<typeof parseRemoteOptions>;
