#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
// Master connection control: a marker file stands for the socket.
function master(options, flags, destination) {
  const marker = join(process.env.FAKE_ROOT, `master-${destination}`);
  if (flags.includes("-O check")) {
    if (fs.existsSync(marker)) process.exit(0);
    const socket = options.find((option) => option.startsWith("ControlPath="));
    const path = socket?.slice('ControlPath="'.length, -1);
    console.error(
      `Control socket connect(${path}): ${fs.existsSync(path) ? "Connection refused" : "No such file or directory"}`,
    );
    process.exit(255);
  }
  if (flags.includes("-O exit") || flags.includes("-O stop")) {
    if (
      fs.existsSync(
        join(process.env.FAKE_ROOT, `fail-disconnect-${destination}`),
      )
    )
      process.exit(255);
    if (!fs.existsSync(marker)) process.exit(255);
    fs.rmSync(marker);
    process.exit(0);
  }
  if (options.includes("BatchMode=yes")) process.exit(2);
  if (destination === "denied") {
    console.error("Permission denied (password).");
    process.exit(255);
  }
  fs.writeFileSync(marker, options.join("\n"));
  process.exit(0);
}
function parse(args) {
  const options = [];
  const flags = [];
  for (;;) {
    if (args[0] === "-o") options.push(args.splice(0, 2)[1]);
    else if (args[0] === "-O") flags.push(`-O ${args.splice(0, 2)[1]}`);
    else if (args[0] === "-N" || args[0] === "-f") flags.push(args.shift());
    else return { options, flags };
  }
}
function main() {
  const args = process.argv.slice(2);
  fs.appendFileSync(
    join(process.env.FAKE_ROOT, "calls"),
    `${JSON.stringify(args)}\n`,
  );
  const { options, flags } = parse(args);
  if (args.shift() !== "--") process.exit(2);
  if (flags.length) master(options, flags, args[0]);
  if (args.length !== 2) process.exit(2);
  const [destination, command] = args;
  const refusal = join(process.env.FAKE_ROOT, `refuse-channel-${destination}`);
  if (
    fs.existsSync(refusal) &&
    (fs.readFileSync(refusal, "utf8") !== "dispatch" ||
      command.includes("'dispatch'"))
  ) {
    console.error(
      "mux_client_request_session: session request failed: Session open refused by peer",
    );
    // Match OpenSSH falling through to a fresh connection unless guarded.
    if (options.includes("ProxyCommand=false")) process.exit(255);
  }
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
