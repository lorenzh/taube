// Pause the real detached worker at filesystem and IPC boundaries. A parent
// can inspect its locks or kill it without introducing hooks into the runner.
if (process.argv[2] === "_dispatch-worker") {
  const fs = require("node:fs");
  const { join } = require("node:path");
  const { syncBuiltinESMExports } = require("node:module");
  const { DatabaseSync } = require("node:sqlite");
  const home = process.env.LOSOFT_TAUBE_HOME;
  const phase = process.env.TAUBE_TEST_SLOT_PHASE;
  const slot = join(home, "slots/local/global/0");
  const marker = join(home, `${phase}-${process.pid}`);
  const pause = (data = {}) => {
    fs.writeFileSync(marker, JSON.stringify(data));
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(`${marker}.go`) && Date.now() < deadline)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  };
  process.prependListener("message", (message) => {
    if (phase === "registered" && message === "start") pause();
  });
  const { link, rename, rm } = fs.promises;
  fs.promises.link = async (from, to) => {
    if (phase === "creation" && to === slot) pause({ from });
    return link(from, to);
  };
  fs.promises.rm = async (path, ...args) => {
    if (
      phase === "before" &&
      typeof path === "string" &&
      path.startsWith(join(home, "queue/local/")) &&
      path.endsWith(".json")
    )
      pause();
    return rm(path, ...args);
  };
  fs.promises.rename = async (from, to) => {
    if (to === slot) {
      const data = JSON.parse(fs.readFileSync(from));
      if (typeof data.adapter?.pid === "number") {
        if (phase === "spawned") pause(data.adapter);
        if (phase === "published") {
          const close = DatabaseSync.prototype.close;
          DatabaseSync.prototype.close = function () {
            close.call(this);
            DatabaseSync.prototype.close = close;
            pause(data.adapter);
          };
        }
      }
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
}
