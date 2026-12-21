// Enforce the declared cardinality of string options before parseArgs' last value can be used.
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";

export class RepeatedOptionError extends Error {}

export function rejectRepeatedOptions(
  tokens: NonNullable<ReturnType<typeof parseArgs>["tokens"]>,
  options: ParseArgsOptionsConfig,
) {
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const { name } = token;
    const option = options[name];
    if (option?.type !== "string" || option.multiple) continue;
    if (seen.has(name))
      throw new RepeatedOptionError(`Use --${name} only once.`);
    seen.add(name);
  }
}

export function parseCommandArgs<
  const Options extends ParseArgsOptionsConfig,
>(config: { args?: string[]; options: Options; allowPositionals?: boolean }) {
  const parsed = parseArgs({ ...config, tokens: true });
  rejectRepeatedOptions(parsed.tokens, config.options);
  return parsed;
}

// Recover the requested diagnostic format even when argument parsing failed.
export function requestedOutput(args: string[]) {
  const output = parseArgs({
    args,
    strict: false,
    options: { output: { type: "string", multiple: true } },
  }).values.output?.at(-1);
  return typeof output === "string" ? output : undefined;
}
