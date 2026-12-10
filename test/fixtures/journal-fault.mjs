// Imported only as the journal module's fs binding in the isolated fault test.
export * from "node:fs";

import {
  existsSync,
  readFileSync,
  readlinkSync,
  writeFileSync as write,
} from "node:fs";
import { resolve } from "node:path";

let injected = false;
export function writeFileSync(fd, line, ...args) {
  if (!injected && typeof fd === "number") {
    const event = JSON.parse(line);
    if (
      event.type === "dispatch_started" &&
      event.path === "fan[1]" &&
      readlinkSync(`/proc/self/fd/${fd}`) ===
        resolve("workflows", event.runId, "events.jsonl")
    ) {
      if (!existsSync("pids") || !readFileSync("pids", "utf8").endsWith("\n"))
        throw Error("Missing peer receipt");
      injected = true;
      throw Object.assign(Error("EIO: fixture journal append"), {
        code: "EIO",
      });
    }
  }
  return write(fd, line, ...args);
}
