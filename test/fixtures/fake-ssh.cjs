#!/usr/bin/env bun
const fs = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const { createServer } = require("node:net");

function controlPath(options) {
  const option = options.find((value) => value.startsWith('ControlPath="'));
  return option
    ?.slice(13, -1)
    .replaceAll("%%", "%")
    .replace(/\\(["\\])/g, "$1");
}

function event(kind, destination) {
  fs.appendFileSync(
    join(process.env.FAKE_ROOT, "events"),
    `${kind} ${destination}\n`,
  );
}

// Keep only a socket inode. The fixture never needs a listening service.
function bind(path, next) {
  if (process.platform === "linux") {
    const result = spawnSync(
      "python3",
      [
        "-c",
        "import os, stat, sys\ntry: os.mknod(sys.argv[1], stat.S_IFSOCK | 0o600)\nexcept FileExistsError: pass",
        path,
      ],
      { stdio: "inherit" },
    );
    if (result.status !== 0) process.exit(2);
    return next();
  }
  const server = createServer();
  server.unref();
  server.listen(path, next);
}

const fixtureFingerprint = `SHA256:${"A".repeat(43)}`;

function agentEvidence(options, log) {
  if (!log) return;
  const mode = process.env.FAKE_AGENT_AUTH;
  if (options.includes("AddKeysToAgent=yes") && mode === "load")
    fs.writeFileSync(join(process.env.FAKE_ROOT, "agent-state"), "match");
  if (mode === "vanish")
    fs.writeFileSync(join(process.env.FAKE_ROOT, "agent-state"), "dead");
  fs.writeFileSync(log, authenticationLog(options, mode), { mode: 0o600 });
}

function authenticationLog(options, mode) {
  const pid = `(pid=${process.pid})`;
  const lines = [
    `debug1: sshconnect2.c:input_userauth_failure():628 ${pid}: Authentications that can continue: publickey,password`,
    `debug1: sshconnect2.c:userauth_pubkey():1867 ${pid}: Offering public key: PRIVATE-FIXTURE ED25519 ${fixtureFingerprint} explicit`,
    mode !== "unknown" &&
      `debug1: sshconnect2.c:input_userauth_pk_ok():716 ${pid}: Server accepts key: PRIVATE-FIXTURE ${mode === "certificate" ? "ED25519-CERT" : "ED25519"} ${fixtureFingerprint} explicit${mode === "load" ? "" : " agent"}`,
    (mode === "fail" || mode === "fallback") &&
      `debug1: sshconnect.c:maybe_add_key_to_agent():1625 ${pid}: could not add identity to agent: PRIVATE-FIXTURE (-27)`,
    mode === "vanish" &&
      `debug3: sshconnect.c:maybe_add_key_to_agent():1608 ${pid}: no authentication agent, not adding key`,
    mode === "load" &&
      `debug1: sshconnect.c:maybe_add_key_to_agent():1623 ${pid}: identity added to agent: PRIVATE-FIXTURE`,
    mode === "fallback" &&
      `debug1: sshconnect2.c:userauth_pubkey():1881 ${pid}: Trying private key: OTHER-FIXTURE`,
    mode === "partial" &&
      `sshconnect2.c:input_userauth_failure():623 ${pid}: Authenticated using "publickey" with partial success.`,
    ...completionLog(options, mode, pid),
  ];
  return `${lines.filter(Boolean).join("\r\n")}\r\n`;
}

function completionLog(options, mode, pid) {
  const completion = 'Authenticated to pi5 ([127.0.0.1]:22) using "publickey".';
  const tracesCompletion = options.some((option) =>
    /^LogVerbose=.*sshconnect2\.c:ssh_userauth2\(\):\*/.test(option),
  );
  return [
    mode === "injected" && completion,
    mode === "wrong-pid" &&
      `sshconnect2.c:ssh_userauth2():469 (pid=1): ${completion}`,
    mode === "wrong-function" &&
      `sshconnect2.c:userauth_pubkey():1867 ${pid}: ${completion}`,
    mode === "embedded-line" &&
      `diagnostic\nsshconnect2.c:ssh_userauth2():469 ${pid}: ${completion}`,
    mode === "duplicate-completion" &&
      `sshconnect2.c:ssh_userauth2():469 ${pid}: ${completion}`,
    tracesCompletion &&
      !["injected", "wrong-pid", "wrong-function", "embedded-line"].includes(
        mode,
      ) &&
      `sshconnect2.c:ssh_userauth2():469 ${pid}: ${["password", "duplicate-completion"].includes(mode) ? completion.replace('"publickey"', '"password"') : completion}`,
  ];
}

function dumpConfig() {
  console.error("OpenSSH_fixture");
  if (process.env.FAKE_SSH_CONFIG)
    console.error(
      `debug1: Reading configuration data ${process.env.FAKE_SSH_CONFIG}`,
    );
  console.log(`addkeystoagent ${process.env.FAKE_AGENT_POLICY ?? "false"}`);
  if (process.env.FAKE_EFFECTIVE_AGENT)
    console.log(`identityagent ${process.env.FAKE_EFFECTIVE_AGENT}`);
  if (process.env.FAKE_SSH_JUMP) console.log("proxyjump fixture-jump");
}

function checkMaster(path, marker) {
  if (!fs.existsSync(path) || !fs.existsSync(marker)) {
    fs.writeSync(
      2,
      `Control socket connect(${path}): No such file or directory\n`,
    );
    process.exit(255);
  }
  const response = process.env.FAKE_MUX_RESPONSE;
  if (response === "failed") {
    fs.writeSync(2, "mux check failed\n");
    process.exit(255);
  }
  if (process.env.FAKE_REPLACE_ON_CHECK) {
    fs.renameSync(path, `${path}.previous`);
    return bind(path, () => {
      fs.writeSync(2, `Master running (pid=${process.env.FAKE_MASTER_PID})\n`);
      process.exit(0);
    });
  }
  fs.writeSync(
    2,
    `${response ?? `Master running (pid=${process.env.FAKE_MASTER_PID})`}\n`,
  );
  process.exit(0);
}

function master(options, flags, destination, log) {
  const path = controlPath(options);
  const marker = join(
    process.env.FAKE_ROOT,
    `master-${destination.replaceAll("/", "_")}`,
  );
  if (!path) process.exit(2);
  if (flags.includes("-O check")) return checkMaster(path, marker);
  if (flags.includes("-O exit") || flags.includes("-O stop")) {
    if (
      !fs.existsSync(path) ||
      !fs.existsSync(marker) ||
      fs.existsSync(
        join(process.env.FAKE_ROOT, `fail-disconnect-${destination}`),
      )
    )
      process.exit(255);
    fs.rmSync(path);
    fs.rmSync(marker, { force: true });
    process.exit(0);
  }
  event("fresh", destination);
  event("auth", destination);
  if (process.env.FAKE_AGENT_AUTH === "agent-only") {
    const state = join(process.env.FAKE_ROOT, "agent-state");
    if (!fs.existsSync(state) || fs.readFileSync(state, "utf8") !== "match") {
      console.error("Permission denied (publickey).");
      process.exit(255);
    }
  }
  if (destination === "denied") {
    console.error("Permission denied (password).");
    process.exit(255);
  }
  agentEvidence(options, log);
  bind(path, () => {
    fs.writeFileSync(marker, options.join("\n"));
    process.exit(0);
  });
}
function parse(args) {
  const options = [];
  const flags = [];
  let log;
  for (;;) {
    if (args[0] === "-E") log = args.splice(0, 2)[1];
    else if (["-G", "-vvv", "-N", "-f", "-MN"].includes(args[0]))
      flags.push(args.shift());
    else if (args[0] === "-F") args.splice(0, 2);
    else if (args[0] === "-o") options.push(args.splice(0, 2)[1]);
    else if (args[0] === "-O") flags.push(`-O ${args.splice(0, 2)[1]}`);
    else return { options, flags, log };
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
        slots: { limit: null, used: 0, free: null },
        runningSessions: ["private"],
        poolSessions: { codex: ["private"] },
        placementAuth: { private: true },
        operationConfirmation: { private: true },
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
  if (args[0] === "-V" && process.env.FAKE_SSH_VERSION) {
    console.error(`OpenSSH_${process.env.FAKE_SSH_VERSION} fixture`);
    return;
  }
  const { options, flags, log } = parse(args);
  if (args.shift() !== "--") process.exit(2);
  if (flags.includes("-G")) return dumpConfig();
  if (flags.length) return master(options, flags, args[0], log);
  if (args.length !== 2) process.exit(2);
  const [destination, command] = args;
  const path = controlPath(options);
  if (path && fs.existsSync(path)) refuseChannel(options, destination, command);
  if (!path || !fs.existsSync(path)) {
    if (options.includes("ProxyCommand=false")) process.exit(255);
    event("fresh", destination);
    event("auth", destination);
    if (
      path &&
      options.includes("ControlMaster=auto") &&
      !process.env.FAKE_NO_TRANSIENT
    )
      return bind(path, () => runRemote(destination, command));
  }
  runRemote(destination, command);
}
function runRemote(destination, command) {
  event("command", destination);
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
      HOME: cwd,
      ...(destination.startsWith("launcher-") && { PATH: cwd }),
    },
  });
  process.exit(child.status ?? 1);
}
main();
