#!/usr/bin/env bun
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = process.env.FAKE_ROOT;
const socket = process.env.SSH_AUTH_SOCK;
const args = process.argv.slice(2);
if (args.join(" ") !== "-l -E sha256") process.exit(99);
if (socket !== join(root, "agent")) process.exit(2);

const file = join(root, "agent-state");
const state = existsSync(file) ? readFileSync(file, "utf8") : "empty";
if (state === "dead") process.exit(2);
if (state === "empty") {
  console.log("The agent has no identities.");
  process.exit(1);
}
if (state === "unrelated" || state === "multiple") {
  console.log(`256 SHA256:${"B".repeat(43)} PRIVATE-FIXTURE (ED25519)`);
}
if (state === "match" || state === "multiple") {
  console.log(`256 SHA256:${"A".repeat(43)} PRIVATE-FIXTURE (ED25519)`);
}
