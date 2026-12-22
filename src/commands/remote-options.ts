import { parseArgs } from "node:util";
import { permissionModeOptions } from "../permission.ts";
import { rewriteWorktreeArgs } from "../worktree-args.ts";
import { dispatchOptions, surfacesOptions } from "./forwarded-options.ts";
import { rejectRepeatedOptions } from "./parse-args.ts";
import { listOptions, sessionOptions } from "./session-options.ts";

const transportOptions = {
  host: { type: "string" },
  "repo-local": { type: "string" },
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

export function placementArgs(p: RemoteOptions, name: string) {
  const labels = p.values.get("host-label") ?? [];
  const raw = p.get("host-wait-ms");
  if (name !== "auto" && (labels.length || raw !== undefined))
    throw new Error("--host-label and --host-wait-ms require --host auto");
  const wait = Number(raw ?? 0);
  if (!Number.isSafeInteger(wait) || wait < 0)
    throw new Error("invalid --host-wait-ms");
  return { labels, wait };
}
