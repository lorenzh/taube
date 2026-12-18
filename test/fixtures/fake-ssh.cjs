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

// OpenSSH -E sends every message, including transport failures, to the log
// file instead of stderr.
function diagnose(log, text) {
  if (log) fs.appendFileSync(log, `${text}\n`, { mode: 0o600 });
  else fs.writeSync(2, `${text}\n`);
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
  // Only a retained identity can authenticate without a fresh passphrase.
  if (process.env.FAKE_AGENT_AUTH === "agent-only") {
    const state = join(process.env.FAKE_ROOT, "agent-state");
    if (!fs.existsSync(state) || fs.readFileSync(state, "utf8") !== "match") {
      diagnose(log, "Permission denied (publickey).");
      process.exit(255);
    }
  }
  if (destination === "denied") {
    // A real client logs its key attempts through LogVerbose and prints the
    // server's refusal, both into the -E log.
    if (log)
      fs.appendFileSync(
        log,
        `debug1: sshconnect2.c:userauth_pubkey():1867 (pid=${process.pid}): Offering public key: PRIVATE-FIXTURE ED25519 ${fixtureFingerprint} explicit\r\n`,
        { mode: 0o600 },
      );
    diagnose(log, "Permission denied (password).");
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
function rewriteProbe(text, fixture) {
  const info = JSON.parse(text);
  if (fixture === "saturated") {
    info.status.slots.free = 0;
  } else {
    delete info.canInitializeReplay;
    delete info.receiverHomeError;
    info.features =
      fixture === "classic" ? ["launcher-consent-v1"] : ["request-replay-v1"];
    delete info.receiverHomeId;
    if (fixture === "malformed") info.receiverHomeId = "bad-id";
  }
  return JSON.stringify(info);
}
function printProbe(stdout, fixture) {
  const raw = stdout.toString();
  // A framed environment probe carries the receiver's host-info as one of its
  // NUL-separated fields. Rewrite that field and leave the frame intact.
  if (raw.includes("\0")) {
    const fields = raw.split("\0");
    const index = fields.findIndex((field) => field.startsWith("{"));
    if (index !== -1) fields[index] = rewriteProbe(fields[index], fixture);
    process.stdout.write(fields.join("\0"));
    return;
  }
  console.log(rewriteProbe(raw, fixture));
}
function dispatchFault(command) {
  if (command.includes("TAUBE_REPLAY_RELEASE="))
    return process.env.FAKE_DROP_RELEASE === "1";
  if (
    !command.includes("'dispatch'") &&
    !command.includes("'_replay-dispatch'")
  )
    return false;
  if (process.env.FAKE_SKIP_DISPATCH === "1") process.exit(255);
  return process.env.FAKE_DROP_RECEIPT === "1";
}
function childResult(child, probeFixture, dropReceipt) {
  if (probeFixture && child.status === 0)
    printProbe(child.stdout, probeFixture);
  if (dropReceipt && child.status === 0 && child.stdout.length) return 255;
  return child.status ?? 1;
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
// Fixture destinations that answer without spawning a receiver command.
function fixtureDestination(destination, command) {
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
    return true;
  }
  if (destination === "old") {
    console.log(JSON.stringify({ protocolVersion: 2, taubeVersion: "older" }));
    return true;
  }
  if (destination === "malformed") {
    console.log(JSON.stringify({ protocolVersion: 1, status: { slots: {} } }));
    return true;
  }
  const projectProbe =
    destination === "project-only" && command.includes("'host-info'");
  if (
    destination === "partial" ||
    destination === "partial-legacy" ||
    projectProbe
  ) {
    partialInventory(command, destination === "partial-legacy");
    return true;
  }
  return false;
}
function main() {
  const args = process.argv.slice(2);
  fs.appendFileSync(
    join(process.env.FAKE_ROOT, "calls"),
    `${JSON.stringify(args)}\n`,
  );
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
// A fresh proposal must not reuse an abandoned staging path, so the fixture
// occupies the proposed directory exactly once.
function collideWithSetup(cwd, command) {
  if (!process.env.FAKE_SETUP_COLLISION) return;
  const marker = join(cwd, "collision-once");
  if (fs.existsSync(marker)) return;
  const proposed = command.match(/\.staging-[\w.+]+-[a-f0-9-]{36}/);
  if (!proposed) process.exit(2);
  fs.mkdirSync(join(cwd, ".taube/cli", proposed[0]), {
    recursive: true,
    mode: 0o700,
  });
  fs.writeFileSync(marker, proposed[0]);
}
// Transport loss after the mutation ran, and a published launcher that the
// independent recheck must reject.
function finishSetupFixture(cwd, status) {
  if (process.env.FAKE_SETUP_TRANSPORT === "after") process.exit(255);
  if (status === 0 && process.env.FAKE_BREAK_PUBLISHED) {
    const version = process.env.FAKE_NPM_SPEC.split("@").at(-1);
    fs.unlinkSync(join(cwd, ".taube/cli", version, "node_modules/.bin/taube"));
  }
}
function runRemote(destination, command) {
  event("command", destination);
  if (fixtureDestination(destination, command)) return;
  const dropReceipt = dispatchFault(command);
  // A checked host answers the inspection the launch plan verified, so the
  // probe fixture applies to both inspection commands.
  const probeFixture =
    (command.includes("'host-info'") ||
      command.includes("_inspect-host-v1") ||
      command.includes("'taube-check'")) &&
    (process.env.FAKE_REPLAY_PROBE ||
      (process.env.FAKE_SATURATE === destination ? "saturated" : undefined));
  const cwd = join(process.env.FAKE_ROOT, destination);
  const setup = command.includes('require("node:sqlite")');
  if (setup && process.env.FAKE_SETUP_TRANSPORT === "before") process.exit(255);
  if (setup) collideWithSetup(cwd, command);
  const child = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    stdio:
      dropReceipt || probeFixture ? ["inherit", "pipe", "inherit"] : "inherit",
    env: {
      ...process.env,
      LOSOFT_TAUBE_HOME: join(
        process.env.FAKE_ROOT,
        process.env.FAKE_EFFECTIVE_HOME ?? destination,
      ),
      // The environment probe resolves a managed install under $HOME.
      HOME: cwd,
      ...(destination.startsWith("launcher-") && { PATH: cwd }),
    },
  });
  if (setup) finishSetupFixture(cwd, child.status);
  process.exit(childResult(child, probeFixture, dropReceipt));
}
main();
