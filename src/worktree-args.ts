export function rewriteWorktreeArgs(args: string[]) {
  return args.map((arg, i) =>
    arg === "--worktree" &&
    (i + 1 === args.length || args[i + 1].startsWith("-"))
      ? "--worktree="
      : arg,
  );
}
