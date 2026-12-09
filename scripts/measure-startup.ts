import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionRecord } from "../src/contract.ts";
import { initialSelection } from "../src/sessions.ts";

const entry = resolve(process.argv[2] ?? "dist/cli.js");
const node = Bun.which("node");
if (!node) throw new Error("Node is required to measure the installed bin.");
const temp = mkdtempSync(join(tmpdir(), "taube-startup-"));
try {
  let model = cpus()[0]?.model;
  try {
    model = readFileSync("/proc/device-tree/model", "utf8").replace(/\0+$/, "");
  } catch {
    // Hosts without a device tree report the CPU model.
  }
  console.log(
    JSON.stringify({
      model,
      platform: platform(),
      arch: arch(),
      node: Bun.spawnSync([node, "--version"]).stdout.toString().trim(),
      entry,
    }),
  );
  for (const records of [0, 100]) {
    const home = join(temp, String(records));
    const directory = join(home, "sessions");
    mkdirSync(directory, { recursive: true });
    for (let i = 0; i < records; i++) {
      const session: SessionRecord = {
        id: `run-${i}`,
        target: "test",
        acpSessionId: null,
        cwd: home,
        dispatcher: "bench",
        status: "completed",
        selection: initialSelection(),
        startedAt: "2026-01-01T00:00:00Z",
        finishedAt: "2026-01-01T00:01:00Z",
        exitCode: 0,
      };
      writeFileSync(
        join(directory, `${session.id}.json`),
        JSON.stringify({ session }),
      );
    }
    for (const args of [
      ["--version"],
      ["--print-home"],
      ["sessions", "list"],
    ]) {
      const times = [];
      for (let i = 0; i < 8; i++) {
        const start = performance.now();
        const result = Bun.spawnSync([node, entry, ...args], {
          env: {
            ...process.env,
            LOSOFT_TAUBE_HOME: home,
            TAUBE_DISPATCHER: "bench",
          },
        });
        times.push(Math.round((performance.now() - start) * 10) / 10);
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        if (
          args[0] === "sessions" &&
          JSON.parse(result.stdout.toString()).sessions.length !== records
        )
          throw new Error("Unexpected session count");
      }
      const [firstMs, ...warmMs] = times;
      console.log(
        JSON.stringify({
          records,
          command: args.join(" "),
          firstMs,
          warmMs,
          medianWarmMs: [...warmMs].sort((a, b) => a - b)[3],
        }),
      );
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
