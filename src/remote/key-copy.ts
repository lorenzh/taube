// Install one confirmed public key using OpenSSH's helper. Only a separate
// public-key login can verify it, even when the helper finds an existing key.
import { execFile } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HostConfig } from "../dispatch-defaults.ts";
import { usesManagedAdmission } from "./admission.ts";
import { controlSocket, inspectConnection, legacyBinding } from "./control.ts";
import { authenticatedFingerprint } from "./key-agent.ts";

export type PublicKey = { path: string; fingerprint: string };
export type KeySetup = {
  status: "verified" | "unverified" | "skipped" | "failed";
  errorCode?:
    | "copy_id_unavailable"
    | "key_login_unverified"
    | "key_copy_failed";
  hint?: string;
};
type SelectKey = (
  keys: PublicKey[],
  destination: string,
) => Promise<PublicKey | undefined>;
const failed: KeySetup = { status: "failed", errorCode: "key_copy_failed" };
const skipped: KeySetup = { status: "skipped" };

function invoke(file: string, args: string[], timeout: number) {
  return new Promise<{
    ok: boolean;
    missing: boolean;
    stdout: string;
    stderr: string;
  }>((done) => {
    execFile(
      file,
      args,
      {
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024,
        env: {
          ...process.env,
          LC_ALL: "C",
          ...(!process.stdin.isTTY && { SSH_ASKPASS_REQUIRE: "never" }),
        },
      },
      (error, stdout, stderr) =>
        done({ ok: !error, missing: error?.code === "ENOENT", stdout, stderr }),
    ).stdin?.end();
  });
}

function safeHelperPath(path: string) {
  if (process.platform === "win32") return !/[\p{Cc}\p{Cf}]/u.test(path);
  return /^[\p{L}\p{N}_.+@/ -]+$/u.test(path);
}

async function inspect(path: string): Promise<PublicKey | undefined> {
  // Some ssh-copy-id versions interpolate the file name into a shell script.
  // Never pass shell expansions, certificates or multi-key files to the helper.
  if (
    !path.endsWith(".pub") ||
    path.endsWith("-cert.pub") ||
    !safeHelperPath(path)
  )
    return;
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 65536) return;
  const line = await readFile(path, "utf8");
  if (
    !/^(?:ssh-|ecdsa-|sk-)[\w@.-]+[ \t]+[A-Za-z0-9+/]+=*(?:[ \t][^\r\n]*)?\r?\n?$/.test(
      line,
    )
  )
    return;
  const result = await invoke(
    "ssh-keygen",
    ["-l", "-E", "sha256", "-f", path],
    3000,
  );
  const fingerprint = /^\d+ (SHA256:[A-Za-z0-9+/]{43}) [^\r\n]+$/.exec(
    result.stdout.trim(),
  )?.[1];
  if (result.ok && fingerprint) return { path, fingerprint };
}

async function available(request: string | undefined) {
  const dir = join(homedir(), ".ssh");
  if (request) {
    const path = resolve(request.endsWith(".pub") ? request : `${request}.pub`);
    const key = await inspect(path);
    return key ? [key] : [];
  }
  const names = await readdir(dir).catch(() => []);
  const keys: PublicKey[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".pub")) continue;
    const key = await inspect(join(dir, name)).catch(() => undefined);
    if (key) keys.push(key);
  }
  return keys;
}

async function options(config: HostConfig, generation: string) {
  const base = controlSocket(config);
  const bound = base && (await legacyBinding(base));
  if (
    !bound ||
    !safeHelperPath(bound.socket.path) ||
    (await inspectConnection(config)).masterGeneration !== generation
  )
    throw new Error("SSH connection lost");
  const args = [
    "-o",
    bound.socket.option,
    "-o",
    "ControlMaster=no",
    "-o",
    "ForwardAgent=no",
  ];
  if (!process.stdin.isTTY)
    args.push("-o", "BatchMode=yes", "-o", "ConnectTimeout=10");
  return args;
}

async function verify(destination: string, key: PublicKey): Promise<KeySetup> {
  const settings = [
    "ControlPath=none",
    "ControlMaster=no",
    "ControlPersist=no",
    "BatchMode=yes",
    "PreferredAuthentications=publickey",
    "IdentitiesOnly=yes",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "AddKeysToAgent=no",
    "ForwardAgent=no",
    "ClearAllForwardings=yes",
    "ConnectTimeout=10",
  ];
  const result = await invoke(
    "ssh",
    [
      "-v",
      "-i",
      key.path.slice(0, -4),
      ...settings.flatMap((s) => ["-o", s]),
      "--",
      destination,
      "true",
    ],
    15000,
  );
  if (result.ok && authenticatedFingerprint(result.stderr) === key.fingerprint)
    return { status: "verified" };
  return {
    status: "unverified",
    errorCode: "key_login_unverified",
    hint: "Fresh key login was not confirmed. The host may also require a second factor.",
  };
}

async function install(
  config: HostConfig,
  key: PublicKey,
  generation: string,
): Promise<KeySetup> {
  if ((await inspect(key.path))?.fingerprint !== key.fingerprint) return failed;
  const args = await options(config, generation);
  const copy = await invoke(
    "ssh-copy-id",
    ["-i", key.path, ...args, config.ssh],
    process.stdin.isTTY ? 90000 : 15000,
  );
  if (copy.missing) return manual(config, key);
  if (!copy.ok) return failed;
  return verify(config.ssh, key);
}

function manual(config: HostConfig, key: PublicKey): KeySetup {
  return {
    status: "failed",
    errorCode: "copy_id_unavailable",
    hint: `Install ssh-copy-id or ask the administrator of ${config.ssh} to add the public key from ${JSON.stringify(key.path)} to your account. Then test a fresh public-key login without the master.`,
  };
}
function regularDestination(destination: string) {
  return (
    /^[a-zA-Z0-9_][a-zA-Z0-9_.@:[\]/-]*$/.test(destination) &&
    !usesManagedAdmission(destination)
  );
}

export async function setupKey(
  config: HostConfig,
  request: string | undefined,
  interactiveLogin: boolean,
  select: SelectKey,
): Promise<KeySetup> {
  const tty = !!process.stdin.isTTY;
  if (!tty && !request) return skipped;
  if (request === undefined && !interactiveLogin) return skipped;
  if (!regularDestination(config.ssh))
    return request === undefined
      ? skipped
      : {
          ...failed,
          hint: "Key setup requires a regular OpenSSH destination.",
        };
  try {
    const keys = await available(request);
    if (!keys.length)
      return request === undefined
        ? skipped
        : { ...failed, hint: "Choose one valid OpenSSH public key (.pub)." };
    const { masterGeneration } = await inspectConnection(config);
    const key = tty ? await select(keys, config.ssh) : keys[0];
    if (!key) return skipped;
    if (process.platform === "win32") return manual(config, key);
    if (!masterGeneration) return failed;
    return await install(config, key, masterGeneration);
  } catch {
    return failed;
  }
}
