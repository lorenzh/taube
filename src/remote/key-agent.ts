// Resolves the destination's agent policy and evaluates private authentication evidence.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute } from "node:path";

import { managedSshArgs, muxSshAdd } from "./admission.ts";
import { managedConfigCommand } from "./mux.ts";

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

const maxEvidence = 256 * 1024;
// Request and accept each event only from its OpenSSH logging site.
const sources: Record<string, RegExp> = {
  "sshconnect2.c:ssh_userauth2": /^Authenticated to /,
  "sshconnect2.c:input_userauth_pk_ok": /^Server accepts key:/,
  "sshconnect2.c:input_userauth_failure":
    /^(?:Authentications that can continue:|Authenticated (?:using |with partial success))/,
  "sshconnect2.c:userauth_pubkey":
    /^(?:Trying private key:|Offering public key:)/,
  "sshconnect2.c:sign_and_send_pubkey":
    /^(?:sign_and_send_pubkey: )?signing failed/,
  "sshconnect.c:maybe_add_key_to_agent":
    /^(?:could not add identity to agent:|no authentication agent, not adding key|identity added to agent:)/i,
};
const trace = Object.keys(sources)
  .map((source) => `${source}():*`)
  .join(",");

export const agentTraceOptions = ["-o", `LogVerbose=${trace}`];

export async function readEvidence(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return;
      const buffer = Buffer.alloc(maxEvidence + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead <= maxEvidence && bytesRead === (await file.stat()).size)
        return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    // Missing or unreadable evidence cannot establish readiness.
  }
}

function query(command: string, args: string[], env?: NodeJS.ProcessEnv) {
  return new Promise<{
    code: number | string | null | undefined;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    execFile(
      command,
      args,
      { env, timeout: 1500, killSignal: "SIGKILL", maxBuffer: maxEvidence },
      (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout, stderr }),
    ).stdin?.end();
  });
}

async function unsetPolicy(stderr: string) {
  // ssh -G prints the same value for explicit "no" and the default. Check
  // only config files OpenSSH reports reading, including active Includes.
  if (!/^OpenSSH_/m.test(stderr)) return false;
  const paths = [
    ...stderr.matchAll(/^debug1: Reading configuration data ([^\r\n]+)\r?$/gm),
  ].map((match) => match[1]);
  for (const path of new Set(paths)) {
    if (
      !isAbsolute(path) ||
      path.includes("\\") ||
      Buffer.byteLength(path) >= 200
    )
      return false;
    const source = await readEvidence(path);
    if (
      source === undefined ||
      /addkeystoagent|^[ \t]*match\b[^\r\n]*\bexec\b/im.test(
        source.replace(/^[ \t]*#.*$/gm, ""),
      )
    )
      return false;
  }
  return true;
}

function agentSocket(value: string | undefined) {
  if (!value) return process.env.SSH_AUTH_SOCK || null;
  // OpenSSH also expands connection-dependent percent tokens. Those need
  // canonical connection context and are left to OpenSSH.
  if (value.includes("%")) return undefined;
  let path = value;
  if (path.startsWith("~/")) {
    try {
      path = userInfo().homedir + path.slice(1);
    } catch {
      return undefined;
    }
  } else if (path.startsWith("~")) return undefined;
  let missing = false;
  const expanded = path.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
    const resolved = process.env[name];
    if (resolved === undefined) missing = true;
    return resolved ?? "";
  });
  if (missing) return undefined;
  if (expanded === "none") return null;
  if (expanded === "SSH_AUTH_SOCK") return process.env.SSH_AUTH_SOCK || null;
  const variable = /^\$([a-z_][a-z0-9_]*)$/i.exec(expanded)?.[1];
  if (variable) return process.env[variable] || null;
  if (expanded.startsWith("$")) return undefined;
  return expanded || null;
}

type AgentInventory =
  | { status: "reachable"; fingerprints: Set<string> }
  | { status: "unavailable" | "unknown" };

async function inventory(
  socket: string | null | undefined,
  executable: string,
): Promise<AgentInventory> {
  if (socket === undefined) return { status: "unknown" };
  if (socket === null) return { status: "unavailable" };
  const { code, stdout, stderr } = await query(
    executable,
    ["-l", "-E", "sha256"],
    {
      ...process.env,
      LC_ALL: "C",
      SSH_AUTH_SOCK: socket,
    },
  );
  if (code === 2) return { status: "unavailable" };
  if (code === 1 && (stdout + stderr).trim() === "The agent has no identities.")
    return { status: "reachable", fingerprints: new Set() };
  if (code !== 0) return { status: "unknown" };
  const matches = stdout.matchAll(/^\d+ (SHA256:[A-Za-z0-9+/]{43}) /gm);
  return {
    status: "reachable",
    fingerprints: new Set(Array.from(matches, (m) => m[1])),
  };
}

type AgentRoute = { argv: string[]; managed: boolean };

async function destinationAgent({ argv, managed }: AgentRoute) {
  const [ssh, ...args] = argv;
  const { code, stdout, stderr } = managed
    ? await query(...managedConfigCommand([ssh, ...agentTraceOptions, ...args]))
    : await query(ssh, ["-G", "-vvv", ...args]);
  const settings = new Map(
    stdout.split(/\r?\n/).map((line) => {
      const space = line.indexOf(" ");
      return [line.slice(0, space), line.slice(space + 1)];
    }),
  );
  const policy = settings.get("addkeystoagent");
  if (code !== 0 || policy === undefined) return;
  // The managed argv supplies -F /dev/null and no retention override.
  const disabled = ["no", "false"].includes(policy);
  const unset = disabled && (managed || (await unsetPolicy(stderr)));
  const direct = ["proxycommand", "proxyjump"].every((key) =>
    [undefined, "none"].includes(settings.get(key)),
  );
  return {
    disabled,
    unset,
    socket: agentSocket(settings.get("identityagent")),
    direct,
  };
}

type Plan = { add: boolean; socket: string; sshAdd: string; observe: boolean };
const skipped: KeyAgent = { status: "skipped" };
const unknown: KeyAgent = { status: "unknown" };

// Older clients must still be able to open the master.
async function supportsTrace() {
  const result = await query("ssh", [
    "-G",
    "-F",
    "/dev/null",
    ...agentTraceOptions,
    "--",
    "localhost",
  ]);
  return result.code === 0;
}

async function plan(
  destination: string,
  consent: KeyConsent,
  managed: boolean,
): Promise<Plan | KeyAgent> {
  const route = {
    managed,
    argv: managed ? managedSshArgs(destination) : ["ssh", "--", destination],
  };
  const sshAdd = managed ? muxSshAdd : "ssh-add";
  if (!consent.requested) {
    const candidate = await destinationAgent(route);
    if (
      !candidate?.unset ||
      (await inventory(candidate.socket, sshAdd)).status !== "reachable" ||
      !(await consent.ask?.())
    )
      return skipped;
  }
  // An interactive prompt can outlive a policy or agent change.
  const effective = await destinationAgent(route);
  if (!effective) return unknown;
  const { disabled, unset, socket, direct } = effective;
  if (disabled && !unset) return skipped;
  const agent = await inventory(socket, sshAdd);
  if (agent.status === "unavailable") return unavailable();
  if (agent.status !== "reachable" || !socket) return unknown;
  const observe = direct && (managed || (await supportsTrace()));
  return { socket, sshAdd, add: unset, observe };
}

export async function prepareKeyAgent(
  destination: string,
  consent: KeyConsent,
  managed: boolean,
) {
  const result =
    consent.requested || consent.ask
      ? await plan(destination, consent, managed).catch(() => unknown)
      : skipped;
  return {
    options: "add" in result && result.add ? ["-o", "AddKeysToAgent=yes"] : [],
    observe: "observe" in result && result.observe,
    async finish(diagnostic: string): Promise<KeyAgent> {
      if ("status" in result) return result;
      if (!result.observe) return unknown;
      return verifyAgent(result, diagnostic);
    },
  };
}

// Only complete OpenSSH records emitted by the authenticating process count.
// A banner, a nested client or a newline in a key name cannot supply a record.
export function authenticationLines(log: string, pid: number) {
  const lines: string[] = [];
  for (const line of log.split("\r\n").slice(0, -1)) {
    const tag =
      /^(?:debug[123]: )?(sshconnect2?\.c:[a-z_0-9]+)\(\):\d+ \(pid=(\d+)\): (.*)$/.exec(
        line,
      );
    if (tag && Number(tag[2]) === pid && sources[tag[1]]?.test(tag[3]))
      lines.push(tag[3]);
  }
  return lines.join("\n");
}

async function verifyAgent(
  { socket, sshAdd }: Plan,
  diagnostic: string,
): Promise<KeyAgent> {
  const attempt = finalAttempt(diagnostic);
  const addFailed = attempt?.some((line) =>
    /^(?:could not add identity to agent:|no authentication agent, not adding key)/i.test(
      line,
    ),
  );
  const key = acceptedKey(attempt);
  const listed = await inventory(socket, sshAdd);
  const status = listed.status === "unavailable" ? unavailable() : unknown;
  if (addFailed) return { ...status, errorCode: "key_add_failed" };
  if (
    !key ||
    (!key.agent && !attempt?.includes(`identity added to agent: ${key.name}`))
  )
    return status;
  if (listed.status === "reachable" && listed.fingerprints.has(key.fingerprint))
    return { status: "ready" };
  return listed.status === "unknown"
    ? unknown
    : { ...status, errorCode: "key_add_failed" };
}

export function loginMethod(diagnostic: string) {
  const logins = [
    ...diagnostic.matchAll(
      /^(?:debug1: )?Authenticated to .* using "([\w-]+)"\.\r?$/gm,
    ),
  ];
  if (logins.length === 1) return logins[0][1];
}

// Server acceptance precedes signing. A rejection or another key attempt
// invalidates it, and a multi-factor exchange has no single proven identity.
function finalAttempt(diagnostic: string) {
  if (
    loginMethod(diagnostic) !== "publickey" ||
    /partial success/i.test(diagnostic)
  )
    return;
  const lines = diagnostic
    .split(/\r?\n/)
    .map((line) => line.replace(/^debug[123]: /, ""));
  const end = lines.findIndex((line) => line.startsWith("Authenticated to "));
  if (
    end < 0 ||
    end !== lines.findLastIndex((line) => line.startsWith("Authenticated to "))
  )
    return;
  const before = lines.slice(0, end);
  const last = before.findLastIndex((line) =>
    /^(?:Authentications that can continue:|Trying private key:|Offering public key:|Next authentication method:|(?:sign_and_send_pubkey: )?signing failed)/.test(
      line,
    ),
  );
  return before.slice(last + 1);
}

function acceptedKey(attempt?: string[]) {
  const accepted = attempt?.filter((line) =>
    line.startsWith("Server accepts key:"),
  );
  if (accepted?.length !== 1) return;
  const match =
    /^Server accepts key: (.+) (?:RSA|DSA|ECDSA|ED25519) (SHA256:[A-Za-z0-9+/]{43})(?: explicit)?( agent)?$/.exec(
      accepted[0],
    );
  if (match)
    return { name: match[1], fingerprint: match[2], agent: !!match[3] };
}

export function authenticatedFingerprint(diagnostic: string) {
  return acceptedKey(finalAttempt(diagnostic))?.fingerprint;
}
