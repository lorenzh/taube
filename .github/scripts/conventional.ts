export const headings = {
  feat: "Features",
  fix: "Fixes",
  docs: "Documentation",
  style: "Style",
  refactor: "Refactoring",
  perf: "Performance",
  test: "Tests",
  build: "Build",
  ci: "CI",
  chore: "Chores",
  revert: "Reverts",
};

export function parseSubject(subject: string) {
  if (/[\r\n\u2028\u2029]/u.test(subject)) return;
  const match = /^([a-z]+)(?:\(([^()]+)\))?(!)?: (.+)$/u.exec(subject);
  if (!match || !Object.hasOwn(headings, match[1])) return;
  const [, type, scope, breaking, description] = match;
  if ((scope !== undefined && !scope.trim()) || !description.trim()) return;
  return {
    type: type as keyof typeof headings,
    scope,
    breaking: !!breaking,
    description: description.trim(),
  };
}
