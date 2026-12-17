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
function partialInventory(command, legacy) {
  if (
    command.includes("'dispatch' 'codex'") ||
    (legacy && command.includes("'dispatch' 'claude'"))
  ) {
    console.log(
      JSON.stringify({ sessionId: "fixture-session", status: "completed" }),
    );
    return;
  }
  console.log(
    JSON.stringify({
      protocolVersion: 1,
      taubeVersion: "fixture",
      status: {
        slots: { limit: null, free: null, used: 0 },
        targetSlots: {},
        targetPools: {},
        adapters: [
          {
            id: "codex",
            available: true,
            authenticated: true,
            ...(!legacy && {
              availability: "installed",
              launcherSource: "path",
              installedOnlyEligible: true,
            }),
          },
          {
            id: "claude",
            available: false,
            authenticated: null,
            ...(!legacy && {
              availability: "install-required",
              launcherSource: "unavailable",
              installedOnlyEligible: false,
              fix: {
                argv: ["taube", "install", "claude", "npx"],
                runOn: "host",
              },
            }),
          },
          ...(!legacy
            ? [
                {
                  id: "pi-acp",
                  available: false,
                  authenticated: null,
                  availability: "install-required",
                  launcherSource: "unavailable",
                  installedOnlyEligible: false,
                },
              ]
            : []),
        ],
      },
    }),
  );
  return;
}
function refuseChannel(options, destination, command) {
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
  refuseChannel(options, destination, command);
  const errors = {
    denied: "Permission denied (password).",
    down: "ssh: connection refused",
    unverified: "Host key verification failed.",
    unknown:
      "No ED25519 host key is known for unknown and you have requested strict checking.\nHost key verification failed.",
    changed:
      "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.",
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
  if (destination === "malformed") {
    console.log(JSON.stringify({ protocolVersion: 1, status: { slots: {} } }));
    return;
  }
  const projectProbe =
    destination === "project-only" && command.includes("'host-info'");
  if (
    destination === "partial" ||
    destination === "partial-legacy" ||
    projectProbe
  ) {
    return partialInventory(command, destination === "partial-legacy");
  }
  const cwd = join(process.env.FAKE_ROOT, destination);
  const child = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      LOSOFT_TAUBE_HOME: cwd,
      ...(destination.startsWith("launcher-") && { PATH: cwd }),
    },
  });
  process.exit(child.status ?? 1);
}
main();
