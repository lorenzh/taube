// Rendering of a host fix. A structured fix carries argv without shell
// interpolation; a guidance fix carries only a message.
export type CommandFix = { argv: string[]; runOn: "local" | "host" };
type GuidanceFix = { message: string; command: string | null };

export function fixCommand(fix: CommandFix) {
  return fix.argv
    .map((arg) =>
      /^[\w./@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(" ");
}

export function fixHint(fix: CommandFix, name: string) {
  const where = fix.runOn === "host" ? ` on ${name}` : "";
  return ` (run${where}: ${fixCommand(fix)})`;
}

// Append whichever form a host failure carries, so that placement
// diagnostics name the same command as the host listing.
export function fixSuffix(
  fix: CommandFix | GuidanceFix | null | undefined,
  name: string,
) {
  if (!fix) return "";
  return "argv" in fix ? fixHint(fix, name) : `. ${fix.message}`;
}
