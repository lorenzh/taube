// Records receiver inspection separately from npm and can interrupt before proof.
const child = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { syncBuiltinESMExports } = require("node:module");

const entry = process.argv[1] ?? "";
const root = process.env.FAKE_ROOT;
const operation = process.argv[2];
const receiver =
  entry.endsWith("/node_modules/.bin/taube") &&
  ["--version", "_inspect-host-v1"].includes(operation);
const write = fs.writeFileSync.bind(fs);
const record = (kind, detail) =>
  write(
    path.join(root, "inspection"),
    `${JSON.stringify({ kind, entry, operation, detail })}\n`,
    { flag: "a" },
  );

if (receiver || process.env.FAKE_VERIFY_CONTROL) {
  record("entry");
  for (const [module, methods] of [
    [
      fs,
      [
        "appendFileSync",
        "chmodSync",
        "mkdirSync",
        "renameSync",
        "writeFileSync",
      ],
    ],
    [
      fs.promises,
      ["appendFile", "chmod", "mkdir", "rename", "rm", "unlink", "writeFile"],
    ],
  ]) {
    for (const method of methods) {
      const original = module[method];
      module[method] = function (file, ...args) {
        record("filesystem", String(file));
        return Reflect.apply(original, this, [file, ...args]);
      };
    }
  }
  for (const method of ["execFile", "execFileSync", "spawn", "spawnSync"]) {
    const original = child[method];
    child[method] = function (file, ...args) {
      const name = path.basename(file);
      if (["npm", "npx", "uvx", "pnpm"].includes(name)) record("package", name);
      if (
        name === "fixture-adapter" ||
        args
          .flat()
          .some(
            (arg) =>
              typeof arg === "string" && arg.endsWith("taube-test-acp.js"),
          )
      )
        record("adapter", name);
      return Reflect.apply(original, this, [file, ...args]);
    };
  }
  syncBuiltinESMExports();
}

if (process.env.FAKE_SETUP_ABORT && entry.startsWith('{"home":')) {
  const realpath = fs.realpathSync;
  fs.realpathSync = function (pathname, ...args) {
    if (
      pathname.includes("/.staging-") &&
      pathname.endsWith("/node_modules/.bin/taube")
    )
      process.kill(process.pid, "SIGKILL");
    return Reflect.apply(realpath, this, [pathname, ...args]);
  };
}
