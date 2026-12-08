#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
function main() {
  const args = process.argv.slice(2);
  fs.appendFileSync(
    join(process.env.FAKE_ROOT, "calls"),
    `${JSON.stringify(args)}\n`,
  );
  while (args[0] === "-o") args.splice(0, 2);
  if (args.shift() !== "--" || args.length !== 2) process.exit(2);
  const [destination, command] = args;
  const errors = {
    denied: "Permission denied (password).",
    down: "ssh: connection refused",
  };
  if (errors[destination]) {
    console.error(errors[destination]);
    process.exit(255);
  }
  if (destination === "slow") {
    setTimeout(() => process.exit(1), 8000);
    return;
  }
  if (destination === "old") {
    console.log(JSON.stringify({ protocolVersion: 2, taubeVersion: "older" }));
    return;
  }
  const child = spawnSync("sh", ["-c", command], {
    cwd: join(process.env.FAKE_ROOT, destination),
    stdio: "inherit",
    env: {
      ...process.env,
      LOSOFT_TAUBE_HOME: join(process.env.FAKE_ROOT, destination),
    },
  });
  process.exit(child.status ?? 1);
}
main();
