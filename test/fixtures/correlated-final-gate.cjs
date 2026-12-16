const fs = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const originalOpen = fs.open.bind(fs);
fs.open = async (path, ...args) => {
  const handle = await originalOpen(path, ...args);
  if (
    !process.env.TAUBE_WORKFLOW_ATTEMPT_OWNER ||
    typeof path !== "string" ||
    !path.endsWith(".ndjson")
  )
    return handle;
  let final = false;
  const append = handle.appendFile.bind(handle);
  const sync = handle.sync.bind(handle);
  handle.appendFile = async (lines, ...options) => {
    await append(lines, ...options);
    final ||= String(lines)
      .split("\n")
      .some((line) => {
        if (!line) return false;
        const event = JSON.parse(line);
        return event.type === "end" && event.number === 2;
      });
  };
  handle.sync = async (...options) => {
    if (final) {
      final = false;
      const dir = process.env.LOSOFT_TAUBE_HOME;
      await fs.writeFile(join(dir, "correlated-final-reached"), "");
      for (let attempt = 0; ; attempt++) {
        const released = await fs
          .access(join(dir, "correlated-final-release"))
          .then(
            () => true,
            () => false,
          );
        if (released) break;
        if (attempt === 500)
          throw new Error(
            "Timed out waiting for the test to release the correlated final sync.",
          );
        await delay(20);
      }
    }
    await sync(...options);
  };
  return handle;
};
syncBuiltinESMExports();
