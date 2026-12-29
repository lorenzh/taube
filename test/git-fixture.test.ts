// Guard for the shared Git test helper: remote and worktree tests call `git`
// from test/fixtures/remote-host-cli.ts instead of defining their own copy.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dir, "..");

function guardedFiles() {
  const files = ["test/remote-hosts.test.ts"];
  for (const folder of ["test/remote", "test/worktrees"]) {
    for (const path of new Bun.Glob(`${folder}/**/*.ts`).scanSync(root)) {
      files.push(path);
    }
  }
  return files.sort();
}

// Lines on which a file declares its own `git` function or variable.
function ownGitHelpers(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === "git"
    ) {
      lines.push(
        source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

test("remote and worktree tests use the shared git fixture", () => {
  const files = guardedFiles();
  expect(files.length).toBeGreaterThan(1);
  const found = files.flatMap((path) =>
    ownGitHelpers(path, readFileSync(resolve(root, path), "utf8")).map(
      (line) =>
        `${path}:${line} defines its own git helper. Import git from test/fixtures/remote-host-cli.ts.`,
    ),
  );
  expect(found).toEqual([]);
});

test("the guard finds function and variable copies and ignores imports and strings", () => {
  const source = [
    `import { git } from "./fixtures/remote-host-cli.ts";`,
    `function git() {}`,
    `const git = () => {};`,
    `function outer() { const git = () => {}; }`,
    `const text = "function git() {}";`,
    `git(dir, "init");`,
  ].join("\n");
  expect(ownGitHelpers("scratch.test.ts", source)).toEqual([2, 3, 4]);
});
