// Preload before importing the CLI. Exit immediately even if the caller would
// swallow an error and retry from a local cache.
const fs = require("node:fs");
const child = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const { basename } = require("node:path");

function forbidden(operation) {
  process.stderr.write(`Forbidden during inspection: ${operation}\n`);
  process.exit(91);
}

globalThis.fetch = () => forbidden("network");
require("node:net").Socket.prototype.connect = () => forbidden("network");
for (const fn of [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]) {
  child[fn] = (command) =>
    forbidden(
      /^(npm|npx|uvx)(\.exe)?$/i.test(basename(command)) ? "package" : "start",
    );
}
for (const api of [fs, fs.promises]) {
  for (const key of Object.keys(api)) {
    if (
      /^(appendFile|chmod|chown|copyFile|cp|createWriteStream|lchmod|lchown|link|lutimes|mkdir|mkdtemp|rename|rm|rmdir|symlink|truncate|unlink|utimes|writeFile)(Sync)?$/.test(
        key,
      )
    )
      api[key] = () => forbidden("mutation");
  }
  for (const key of ["open", "openSync"]) {
    const open = api[key];
    if (!open) continue;
    api[key] = (path, flags, ...args) => {
      if (
        typeof flags === "number"
          ? flags &
            (fs.constants.O_CREAT |
              fs.constants.O_TRUNC |
              fs.constants.O_WRONLY |
              fs.constants.O_RDWR |
              fs.constants.O_APPEND)
          : flags !== "r"
      )
        forbidden("mutation");
      return open(path, flags, ...args);
    };
  }
}
syncBuiltinESMExports();
