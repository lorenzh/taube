#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const [, , stage, , , , spec] = argv;
const root = process.env.FAKE_ROOT;
fs.appendFileSync(path.join(root, "npm-calls"), `${JSON.stringify(argv)}\n`);
if (
  JSON.stringify(argv) !==
    JSON.stringify([
      "install",
      "--prefix",
      stage,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      process.env.FAKE_NPM_SPEC,
    ]) ||
  !path.isAbsolute(stage) ||
  process.env.npm_config_global !== "false" ||
  fs.statSync(stage).mode & 0o077
)
  process.exit(91);
const mode = process.env.FAKE_NPM_MODE;
if (mode === "unavailable") {
  console.error(`npm error code E404: ${spec}`);
  process.exit(1);
}
if (mode === "offline") {
  console.error("npm error code ENETUNREACH");
  process.exit(1);
}
if (mode === "concurrent") {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 7000;
  while (
    fs
      .readFileSync(path.join(root, "calls"), "utf8")
      .split("\n")
      .filter((line) => line.includes("lock.sqlite")).length < 2
  ) {
    if (Date.now() >= deadline) process.exit(92);
    Atomics.wait(wait, 0, 0, 25);
  }
}
const tree = path.join(stage, "node_modules");
const pkg = path.join(tree, "@losoft/taube");
fs.mkdirSync(pkg, { recursive: true });
fs.mkdirSync(path.join(tree, ".bin"));
const bundle = process.env.FAKE_NPM_BUNDLE;
fs.cpSync(
  process.env.FAKE_NPM_DIST ?? path.join(bundle, "dist"),
  path.join(pkg, "dist"),
  {
    recursive: true,
  },
);
fs.copyFileSync(
  path.join(bundle, "package.json"),
  path.join(pkg, "package.json"),
);
fs.symlinkSync(
  path.join(bundle, "node_modules"),
  path.join(pkg, "node_modules"),
);
fs.symlinkSync("../@losoft/taube/dist/cli.js", path.join(tree, ".bin/taube"));
if (mode === "unverified")
  fs.appendFileSync(
    path.join(pkg, "dist/cli.js"),
    '\nrequire("node:fs").writeFileSync(process.env.HOME + "/unverified-ran", "yes");\n',
  );
