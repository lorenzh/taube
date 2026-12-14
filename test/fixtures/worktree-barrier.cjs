// Pause only the fixture CLI, before it can start a peer. Signal lock
// contention separately so neither race relies on scheduler sleeps.
const fs = require("node:fs");
const { join, dirname, basename } = require("node:path");
const { syncBuiltinESMExports } = require("node:module");
const { DatabaseSync } = require("node:sqlite");
const home = process.env.LOSOFT_TAUBE_HOME;
const phase = process.env.TAUBE_TEST_TREE_PHASE;
const ready = join(home, `${phase}.ready`);
function pause() {
  fs.writeFileSync(ready, "");
  const until = Date.now() + 10000;
  while (!fs.existsSync(`${ready}.go`)) {
    if (Date.now() > until) throw Error("Worktree fixture barrier expired");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
const { link, rename, readFile } = fs.promises;
fs.promises.link = async (from, to) => {
  const result = await link(from, to);
  if (phase === "registered" && dirname(to) === join(home, "sessions")) pause();
  return result;
};
fs.promises.rename = async (from, to) => {
  const result = await rename(from, to);
  if (phase === "marked" && basename(to) === "taube.json") pause();
  return result;
};
fs.promises.readFile = async (path, ...args) => {
  const data = await readFile(path, ...args);
  if (
    phase === "removing" &&
    typeof path === "string" &&
    basename(path) === "taube.json"
  )
    pause();
  return data;
};
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (
    phase === "selected" &&
    sql === "BEGIN IMMEDIATE" &&
    /^writer\.lock(?:\.[\da-f-]{36})?$/.test(basename(this.location()))
  )
    pause();
  try {
    return exec.call(this, sql);
  } catch (e) {
    if (e.errcode === 5 && phase === "waiting") fs.writeFileSync(ready, "");
    throw e;
  }
};
syncBuiltinESMExports();
