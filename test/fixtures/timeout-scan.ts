// Finds test timeouts that bypass `scaled(ms)` and test files that spawn
// processes without `useCliTestTimeout()`. `docs/development/README.md`
// ("Rules for stable tests") states the rule; `test/test-timeouts.test.ts`
// runs this scan over every test file. The scan reads the syntax tree, so
// strings, comments and `timeout:` in plain data never match.
import ts from "typescript";

export type TimeoutProblem = { line: number; message: string };

const fix = "wrap it in scaled(ms) from test/fixtures/timeouts.ts";
const helperFix =
  "call useCliTestTimeout() from test/fixtures/timeouts.ts after the imports";

// Calls whose later arguments carry a timeout, and the index of the first
// argument that may be the bare number: `test(name, fn, ms)`, `hook(fn, ms)`.
const testRoots = new Map([
  ["test", 2],
  ["it", 2],
  ["beforeAll", 1],
  ["beforeEach", 1],
  ["afterAll", 1],
  ["afterEach", 1],
]);

// Process-spawning calls whose options object may hold `timeout:`.
const spawnCalls = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "exec",
  "execSync",
]);

const childProcessModules = new Set(["child_process", "node:child_process"]);
const spawningBunNames = new Set(["spawn", "spawnSync", "$"]);

function line(node: ts.Node) {
  const source = node.getSourceFile();
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

// True for a number written into the test: `5000`, `60_000`, `2 * 60_000`.
function isBareNumber(node: ts.Expression): boolean {
  if (ts.isNumericLiteral(node)) return true;
  if (ts.isParenthesizedExpression(node)) return isBareNumber(node.expression);
  if (ts.isPrefixUnaryExpression(node)) return isBareNumber(node.operand);
  if (ts.isBinaryExpression(node)) {
    return isBareNumber(node.left) && isBareNumber(node.right);
  }
  return false;
}

// The identifier a call chain starts with: `test` for `test.each(x)(...)`.
function rootName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (
    ts.isCallExpression(node) ||
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isParenthesizedExpression(node)
  ) {
    return rootName(node.expression);
  }
  return undefined;
}

// The last name of a callee: `spawn` for `Bun.spawn` and `childProcess.spawn`.
function calleeName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

function problem(node: ts.Node, what: string): TimeoutProblem {
  return {
    line: line(node),
    message: `${what} is a bare number; ${fix}`,
  };
}

// `timeout: <number>` properties of an object literal argument.
function optionTimeouts(args: readonly ts.Expression[]): TimeoutProblem[] {
  return args.flatMap((arg) => {
    if (!ts.isObjectLiteralExpression(arg)) return [];
    return arg.properties.flatMap((property) => {
      if (!ts.isPropertyAssignment(property)) return [];
      const name = property.name;
      const isTimeout =
        (ts.isIdentifier(name) || ts.isStringLiteral(name)) &&
        name.text === "timeout";
      if (!isTimeout || !isBareNumber(property.initializer)) return [];
      return [problem(property, `timeout: ${property.initializer.getText()}`)];
    });
  });
}

function callProblems(call: ts.CallExpression): TimeoutProblem[] {
  const root = rootName(call.expression);
  const name = calleeName(call.expression);
  const second = call.arguments[1];
  const found: TimeoutProblem[] = [];
  const barePosition = root === undefined ? undefined : testRoots.get(root);
  if (barePosition !== undefined) {
    const arg = call.arguments[barePosition];
    if (arg && isBareNumber(arg)) {
      found.push(problem(arg, `test timeout ${arg.getText()}`));
    }
    found.push(...optionTimeouts(call.arguments.slice(1)));
  } else if (name && spawnCalls.has(name)) {
    found.push(...optionTimeouts(call.arguments));
  } else if (name === "setTimeout") {
    // Sockets and servers take the delay first: `socket.setTimeout(ms, fn)`.
    // `globalThis.setTimeout(fn, ms)` still takes it second.
    const first = call.arguments[0];
    const delay =
      ts.isPropertyAccessExpression(call.expression) &&
      first &&
      isBareNumber(first)
        ? first
        : second;
    if (delay && isBareNumber(delay)) {
      found.push(problem(delay, `setTimeout delay ${delay.getText()}`));
    }
  }
  return found;
}

// `import ... from "node:child_process"` or from "bun" with a spawning name.
function importSpawns(node: ts.ImportDeclaration) {
  const module = node.moduleSpecifier;
  if (!ts.isStringLiteral(module)) return false;
  if (childProcessModules.has(module.text)) return true;
  const bindings = node.importClause?.namedBindings;
  if (module.text !== "bun" || !bindings || !ts.isNamedImports(bindings)) {
    return false;
  }
  return bindings.elements.some((element) =>
    spawningBunNames.has((element.propertyName ?? element.name).text),
  );
}

// `Bun.spawn`, `Bun.spawnSync` and `Bun.$`.
function bunSpawns(node: ts.PropertyAccessExpression) {
  return (
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Bun" &&
    spawningBunNames.has(node.name.text)
  );
}

// `require("node:child_process")` and `import("node:child_process")`.
function loadSpawns(node: ts.CallExpression) {
  const [arg] = node.arguments;
  if (!arg || !ts.isStringLiteral(arg)) return false;
  const callee = node.expression;
  const loads = ts.isIdentifier(callee) && callee.text === "require";
  const imports = callee.kind === ts.SyntaxKind.ImportKeyword;
  return (loads || imports) && childProcessModules.has(arg.text);
}

function spawns(node: ts.Node) {
  if (ts.isImportDeclaration(node)) return importSpawns(node);
  if (ts.isPropertyAccessExpression(node)) return bunSpawns(node);
  return ts.isCallExpression(node) && loadSpawns(node);
}

function isHelperCall(node: ts.Node) {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "useCliTestTimeout"
  );
}

// The problems of one test file, in line order.
export function timeoutProblems(path: string, text: string): TimeoutProblem[] {
  const source = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const found: TimeoutProblem[] = [];
  let firstSpawn: number | undefined;
  let hasHelper = false;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) found.push(...callProblems(node));
    hasHelper ||= isHelperCall(node);
    if (firstSpawn === undefined && spawns(node)) firstSpawn = line(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (firstSpawn !== undefined && !hasHelper) {
    found.push({
      line: firstSpawn,
      message: `the file spawns processes but never calls useCliTestTimeout(); ${helperFix}`,
    });
  }
  return found.sort((a, b) => a.line - b.line);
}
