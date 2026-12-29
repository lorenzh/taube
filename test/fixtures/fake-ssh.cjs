#!/usr/bin/env node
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

function completionRecord(mode, completion, pid) {
  switch (mode) {
    case "wrong-pid":
      return completion.replace(`pid=${pid}`, "pid=0");
    case "wrong-function":
      return completion.replace("ssh_userauth2", "userauth_pubkey");
    case "untagged":
      return 'Authenticated to fake using "publickey".';
    case "embedded":
      return `banner\n${completion}`;
    default:
      return completion;
  }
}

function traceAuthentication(options, log, pid) {
  if (!log || !options.some((o) => o.includes("ssh_userauth2():*"))) return;
  const mode = process.env.FAKE_AGENT_AUTH;
  const tag = (fn, text) => `sshconnect2.c:${fn}():42 (pid=${pid}): ${text}`;
  const fingerprint = `SHA256:${"A".repeat(43)}`;
  const added = mode === "load" || process.env.FAKE_KEYS === "empty";
  const method = process.env.FAKE_METHOD || "publickey";
  const completion = tag(
    "ssh_userauth2",
    `Authenticated to fake using "${method}".`,
  );
  const lines = [
    tag("userauth_pubkey", "Offering public key: secret.pkm"),
    tag(
      "input_userauth_pk_ok",
      `Server accepts key: secret.pkm ED25519 ${fingerprint} explicit${added || mode === "opaque" ? "" : " agent"}`,
    ),
    added &&
      `debug1: sshconnect.c:maybe_add_key_to_agent():42 (pid=${pid}): identity added to agent: secret.pkm`,
    (process.env.FAKE_AGENT_ERROR || mode === "fallback") &&
      `debug1: sshconnect.c:maybe_add_key_to_agent():42 (pid=${pid}): could not add identity to agent: secret.pkm (-27)`,
    mode === "fallback" &&
      tag("userauth_pubkey", "Trying private key: other.pkm"),
    mode === "partial" &&
      tag(
        "input_userauth_failure",
        'Authenticated using "publickey" with partial success.',
      ),
    mode === "duplicate" && completion,
    mode === "oversized" && "x".repeat(256 * 1024),
    completionRecord(mode, completion, pid),
  ];
  fs.writeFileSync(log, `${lines.filter(Boolean).join("\r\n")}\r\n`, {
    mode: 0o600,
  });
}

// Stand in for the detached driver without opening a socket or invoking SSH.
function fakeDriver(args) {
  const request = JSON.parse(args.at(-1));
  const action = args.at(-2);
  if (action === "stop") return fs.writeSync(3, "not_connected\n");
  if (!request.argv.includes("/dev/null")) process.exit(2);
  if (action === "config") return showConfiguration(request.argv);
  if (action !== "launch") process.exit(2);
  const { options, log } = parse(request.argv.slice(1));
  fs.writeFileSync(
    join(process.env.FAKE_ROOT, "managed-options"),
    options.join("\n"),
  );
  const pid = process.pid + 1;
  traceAuthentication(options, log, pid);
  console.log(`ready ${pid}`);
}

function master(options, flags, destination, log) {
  const path = controlPath(options);
  const marker = join(process.env.FAKE_ROOT, `master-${destination}`);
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
  traceAuthentication(options, log, process.pid);
  if (flags.includes("-v")) {
    if (process.env.FAKE_AGENT_ERROR)
      console.error("Could not add identity secret.pkm to agent");
    console.error(
      `debug1: Server accepts key: secret.pkm ED25519 SHA256:${"A".repeat(43)} explicit`,
    );
    console.error(
      `Authenticated to fake using "${process.env.FAKE_METHOD || "publickey"}".`,
    );
  }
  event("fresh", destination);
  event("auth", destination);
  if (destination === "denied") {
    if (log) fs.appendFileSync(log, "Permission denied (password).\r\n");
    else console.error("Permission denied (password).");
    process.exit(255);
  }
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
    if (args[0] === "-F") args.splice(0, 2);
    else if (args[0] === "-E") log = args.splice(0, 2)[1];
    else if (args[0] === "-o") options.push(args.splice(0, 2)[1]);
    else if (args[0] === "-O") flags.push(`-O ${args.splice(0, 2)[1]}`);
    else if (args[0] === "-v") flags.push(args.shift());
    else if (args[0] === "-N" || args[0] === "-f") flags.push(args.shift());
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
function showConfiguration(args) {
  if (args.includes("-F") && process.env.FAKE_NO_TRACE) process.exit(255);
  const policy = process.env.FAKE_AGENT_POLICY ?? "false";
  console.error("OpenSSH_fixture");
  if (process.env.FAKE_AGENT_POLICY === "false") {
    const file = join(process.env.FAKE_ROOT, "ssh-config");
    fs.writeFileSync(file, "Host *\n  AddKeysToAgent no\n");
    console.error(`debug1: Reading configuration data ${file}`);
  }
  if (process.env.FAKE_SSH_CONFIG)
    console.error(
      `debug1: Reading configuration data ${process.env.FAKE_SSH_CONFIG}`,
    );
  console.log(`addkeystoagent ${policy}`);
  console.log(`identityagent ${process.env.FAKE_AGENT_SOCKET || "none"}`);
  console.log("identitiesonly yes");
  if (process.env.FAKE_JUMP) console.log("proxyjump gateway");
}
function verifyKey(args) {
  const fresh = [
    "ControlPath=none",
    "ControlMaster=no",
    "BatchMode=yes",
    "PreferredAuthentications=publickey",
  ].every((option) => args.includes(option));
  if (fresh && process.env.FAKE_VERIFY === "mfa") process.exit(255);
  let key = args[2].endsWith("second") ? "B" : "A";
  if (process.env.FAKE_VERIFY === "different") key = "Z";
  console.error(
    `debug1: Server accepts key: secret ED25519 SHA256:${key.repeat(43)} explicit`,
  );
  if (process.env.FAKE_VERIFY === "ambiguous")
    console.error('Authenticated to jump using "publickey".');
  console.error('Authenticated to fake using "publickey".');
}
function main() {
  const args = process.argv.slice(2);
  fs.appendFileSync(
    join(process.env.FAKE_ROOT, "calls"),
    `${JSON.stringify(args)}\n`,
  );
  if (args[0] === "-G") return showConfiguration(args);
  if (args[0] === "-v" && args[1] === "-i" && args.at(-1) === "true")
    return verifyKey(args);
  const { options, flags, log } = parse(args);
  if (args.shift() !== "--") process.exit(2);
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
if (process.argv[2] === "-I") fakeDriver(process.argv.slice(2));
else main();
