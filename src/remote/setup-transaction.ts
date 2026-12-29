// Runs the consented transaction in one destination process under a SQLite lock.
export const setupTransaction = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const [input] = process.argv.slice(1);
const { base, final, stage, version, loginPath, nodePath, npmPath, argv,
  check, identity, proof, verifier } = JSON.parse(input);
const uid = process.getuid();
const launcher = directory => path.join(directory, "node_modules/.bin/taube");
const status = (name, code = null, published = null) =>
  ({ method: "npm", status: name, errorCode: code, published });
const failed = (code = "install_failed") => status("failed", code);
const trusted = (info, check) => check(info) && info.uid === uid && !(info.mode & 0o022);
const env = { ...process.env, PATH: loginPath };
const options = { env, encoding: "utf8", timeout: 5000, maxBuffer: 256 * 1024 };
const lockDir = path.join(base, ".setup-" + version);

function stat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
function directory(file, privateOnly = false) {
  try { fs.mkdirSync(file, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = stat(file);
  if (!info?.isDirectory() || info.uid !== BigInt(uid) ||
      info.mode & (privateOnly ? 0o077n : 0o022n)) throw new Error("unsafe directory");
}
function fingerprint(info) {
  return info && info.isDirectory() && info.uid === BigInt(uid) &&
    !(info.mode & 0o077n) && [info.dev, info.ino, info.birthtimeNs].join(":");
}
function live(group) {
  if (group === null) return false;
  try { process.kill(-group, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}
function reclaim(record) {
  const marker = path.join(lockDir, record);
  const target = path.join(base, record);
  const info = fs.lstatSync(marker);
  if (!trusted(info, value => value.isFile()) || info.size > 4096) return;
  let owner;
  try { owner = JSON.parse(fs.readFileSync(marker, "utf8")); } catch { return; }
  if (owner?.schema !== 1 || typeof owner.stage !== "string" ||
      !(owner.group === null || Number.isSafeInteger(owner.group) && owner.group > 1)) return;
  if (live(owner.group)) return true;
  const current = stat(target);
  if (current && fingerprint(current) !== owner.stage) return;
  if (current) fs.rmSync(target, { recursive: true });
  fs.unlinkSync(marker);
}
function reconcile() {
  const prefix = ".staging-" + version + "-";
  for (const record of fs.readdirSync(lockDir)) {
    if (record.startsWith(prefix) &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(record.slice(prefix.length)) &&
        reclaim(record)) return false;
  }
  return true;
}
function verify(directory) {
  const command = launcher(directory);
  const entry = fs.realpathSync(command);
  const expected = path.join(directory, "node_modules/@losoft/taube/dist/cli.js");
  if (entry !== expected) return false;
  const established = spawnSync(nodePath, ["-e", proof, "--", identity, command], options);
  if (established.status !== 0) return false;
  const reported = spawnSync(command, ["--version"], options);
  if (reported.status !== 0 || reported.stdout.trim() !== version) return false;
  const info = spawnSync(command, ["_inspect-host-v1"], options);
  if (info.status !== 0) return false;
  const checked = spawnSync(nodePath, ["-e", verifier, "--", version], {
    ...options, input: info.stdout,
  });
  return checked.status === 0 && JSON.parse(info.stdout).taubeVersion === version;
}
function recheck() {
  const reply = spawnSync("/bin/sh", ["-c", check.command], options);
  const [open, state, , reportedNode, home, checkedPath, node, npm, supported, end, extra] =
    (reply.stdout ?? "").split("\0");
  if (reply.status !== 0 || open !== check.frame) return failed();
  if (state === "ready") {
    const [, , , , , , source, , , , command, close, tail] = reply.stdout.split("\0");
    if (close !== check.frame || tail !== "") return failed();
    if (source !== "versioned" || command !== launcher(final)) return status("already_installed");
    return verify(final)
      ? status("already_installed", null, command) : failed();
  }
  if (state !== "taube_missing" || end !== check.frame || extra !== "" ||
      home !== path.dirname(path.dirname(base)) || checkedPath !== loginPath ||
      node !== nodePath || npm !== npmPath || supported !== "yes" || !reportedNode)
    return status("environment_changed");
}
function runNpm(record, stageIdentity) {
  return new Promise((resolve, reject) => {
    const npmEnv = Object.fromEntries(Object.entries(env)
      .filter(([name]) => !/^npm_config_(global|cache)$/i.test(name)));
    npmEnv.npm_config_global = "false";
    npmEnv.npm_config_cache = path.join(stage, ".taube-npm-cache");
    // The child cannot start npm until its process group is durably recorded.
    // If the worker dies before sending consent, the pipe closes.
    const child = spawn("/bin/sh", ["-c", 'IFS= read -r start && exec "$@"',
      "taube-npm", npmPath, ...argv.slice(1)], {
      env: npmEnv, detached: true, stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.stdin.on("error", () => {});
    child.once("error", reject);
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }, 90000);
    child.once("close", code => {
      clearTimeout(timer);
      resolve({ code, stderr, group: child.pid });
    });
    try {
      fs.writeFileSync(record, JSON.stringify({
        schema: 1, stage: stageIdentity, group: child.pid,
      }), { mode: 0o600, flag: "wx", flush: true });
      child.stdin.end("start\n");
    } catch (error) {
      child.stdin.destroy();
      reject(error);
    }
  });
}
async function install() {
  if (!reconcile()) return failed();
  const checked = recheck();
  if (checked) return checked;
  if (stat(final)) return failed();
  try { fs.mkdirSync(stage, { mode: 0o700 }); }
  catch (error) { if (error.code === "EEXIST") return failed("staging_collision"); throw error; }
  const record = path.join(lockDir, path.basename(stage));
  const owned = fingerprint(stat(stage));
  if (!owned) return failed();
  try {
    const result = await runNpm(record, owned);
    if (result.code !== 0 || live(result.group)) {
      const unavailable = /\b(?:E404|ETARGET)\b/.test(result.stderr) &&
        result.stderr.includes(argv.at(-1));
      return failed(unavailable ? "version_unavailable" : "install_failed");
    }
    fs.rmSync(path.join(stage, ".taube-npm-cache"), { recursive: true, force: true });
    if (!verify(stage)) return failed();
    if (stat(final))
      return verify(final) ? status("already_installed", null, launcher(final)) : failed();
    try { fs.renameSync(stage, final); }
    catch (error) {
      if (["EEXIST", "ENOTEMPTY"].includes(error.code) && verify(final))
        return status("already_installed", null, launcher(final));
      throw error;
    }
    return status("installed", null, launcher(final));
  } finally {
    if (stat(record)) reclaim(path.basename(record));
    else if (fingerprint(stat(stage)) === owned) fs.rmSync(stage, { recursive: true });
  }
}
async function transaction() {
  directory(path.dirname(base));
  directory(base);
  directory(lockDir, true);
  const lockFile = path.join(lockDir, "lock.sqlite");
  try { fs.closeSync(fs.openSync(lockFile, "wx", 0o600)); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const lock = fs.lstatSync(lockFile);
  if (!trusted(lock, value => value.isFile()) || lock.nlink !== 1)
    return failed();
  // SQLite keeps ownership in the kernel. A dead worker releases its lock
  // without deleting a path another caller may already have opened.
  const db = new DatabaseSync(lockFile);
  try {
    db.exec("PRAGMA busy_timeout = 15000; BEGIN IMMEDIATE");
    return await install();
  } finally { db.close(); }
}
process.umask(0o077);
transaction().catch(() => failed()).then(result => process.stdout.write(JSON.stringify(result)));
`;
