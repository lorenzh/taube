// Keeps SSH-agent consent separate from connection persistence and placement.
// Only OpenSSH can add the identity used to authenticate this destination.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export type KeyAgent = {
  status: "ready" | "unavailable" | "unknown" | "skipped";
  hint?: string;
  errorCode?: "key_add_failed";
};
export type KeyConsent = {
  name: string;
  requested: boolean;
  copyRequested?: boolean;
  ask?: () => Promise<boolean>;
};

function unavailable(): KeyAgent {
  const hints: Record<string, string> = {
    darwin:
      "Start the SSH agent and check UseKeychain in your SSH configuration.",
    win32: "Start the OpenSSH Authentication Agent service.",
  };
  return {
    status: "unavailable",
    hint:
      hints[process.platform] ??
      "Start an SSH agent, for example with keychain on Linux or WSL.",
  };
}

// Keep helper diagnostics, key names and fingerprints out of CLI output.
function query(file: string, args: string[], socket?: string) {
  return new Promise<string | undefined>((resolve) => {
    execFile(
      file,
      args,
      {
        env: {
          ...process.env,
          LC_ALL: "C",
          ...(socket && { SSH_AUTH_SOCK: socket }),
        },
        timeout: 2500,
        maxBuffer: 256 * 1024,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else if (
          file === "ssh-add" &&
          error.code === 1 &&
          (stdout + stderr).trim() === "The agent has no identities."
        )
          resolve("");
        else resolve(undefined);
      },
    ).stdin?.end();
  });
}

function agentSocket(value?: string) {
  if (!value || value === "SSH_AUTH_SOCK") return process.env.SSH_AUTH_SOCK;
  if (value === "none") return;
  const variable = /^\$(?:\{(\w+)\}|(\w+))$/.exec(value);
  if (variable) return process.env[variable[1] ?? variable[2]];
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  if (value.startsWith("/") && !/[$%]/.test(value)) return value;
}

// ssh -G prints "false" both by default and for an explicit "no". Ask the
// OpenSSH parser with a final fallback. First-value-wins leaves any explicit
// policy intact, including settings from Host, Match and Include blocks.
async function permitsOverride(destination: string) {
  const dir = await mkdtemp(join(tmpdir(), "taube-ssh-"));
  try {
    const file = join(dir, "config");
    await writeFile(
      file,
      "Include ~/.ssh/config\nHost *\nInclude /etc/ssh/ssh_config\nHost *\nAddKeysToAgent yes\n",
      { mode: 0o600 },
    );
    const result = await query("ssh", ["-G", "-F", file, "--", destination]);
    return !!result && /^addkeystoagent (true|yes)$/m.test(result);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const inventory = (socket: string) =>
  query("ssh-add", ["-l", "-E", "sha256"], socket);

type Plan = { add: boolean; socket: string; indirect: boolean };
async function plan(
  destination: string,
  consent: KeyConsent,
  managed: boolean,
): Promise<Plan | KeyAgent> {
  if (!consent.requested && !consent.ask) return { status: "skipped" };
  const config = managed
    ? "addkeystoagent false"
    : await query("ssh", ["-G", "--", destination]);
  if (!config || !/^addkeystoagent /m.test(config))
    return { status: "unknown" };
  const socket = agentSocket(/^identityagent (.+)$/m.exec(config)?.[1]);
  if (!socket || (await inventory(socket)) === undefined) return unavailable();
  const disabled = /^addkeystoagent (false|no)$/m.test(config);
  const add = disabled && (managed || (await permitsOverride(destination)));
  if (!add && (disabled || !consent.requested)) return { status: "skipped" };
  if (!consent.requested && !(await consent.ask?.()))
    return { status: "skipped" };
  return {
    socket,
    add,
    indirect: /^proxy(?:jump|command) (?!none$)/m.test(config),
  };
}

export async function prepareKeyAgent(
  destination: string,
  consent: KeyConsent,
  managed: boolean,
) {
  const result = await plan(destination, consent, managed).catch(
    (): KeyAgent => ({ status: "unknown" }),
  );
  const options =
    "add" in result && result.add ? ["-o", "AddKeysToAgent=yes"] : [];
  // The detached mux driver does not return SSH authentication evidence.
  const observe = "socket" in result && !managed && !result.indirect;
  return {
    options,
    observe,
    async finish(diagnostic: string): Promise<KeyAgent> {
      if ("status" in result) return result;
      if (!observe) return { status: "unknown" };
      return verifyAgent(result.socket, diagnostic);
    },
  };
}

async function verifyAgent(
  socket: string,
  diagnostic: string,
): Promise<KeyAgent> {
  const failed: KeyAgent = { status: "unknown", errorCode: "key_add_failed" };
  if (
    /^(?:Could not add identity|Could not add .* to agent|Error adding key)/im.test(
      diagnostic,
    )
  )
    return failed;
  const fingerprint = authenticatedFingerprint(diagnostic);
  if (!fingerprint) return { status: "unknown" };
  const listed = await inventory(socket);
  if (listed === undefined)
    return { ...unavailable(), errorCode: "key_add_failed" };
  return listed.split("\n").some((line) => line.split(/\s+/)[1] === fingerprint)
    ? { status: "ready" }
    : failed;
}

// A filename, several success lines (for example from a jump host), or a
// successful exit by themselves cannot identify the accepted credential.
export function loginMethod(diagnostic: string) {
  const logins = [
    ...diagnostic.matchAll(
      /^(?:debug1: )?Authenticated to .* using "([\w-]+)"\./gm,
    ),
  ];
  if (logins.length === 1) return logins[0][1];
}

export function authenticatedFingerprint(diagnostic: string) {
  const accepted = [
    ...diagnostic.matchAll(
      /^debug1: Server accepts key: .*?\b(SHA256:[A-Za-z0-9+/]{43})(?:\s|$)/gm,
    ),
  ];
  if (accepted.length === 1 && loginMethod(diagnostic) === "publickey")
    return accepted[0][1];
}
