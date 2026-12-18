// Resolves the destination's agent policy and evaluates private authentication evidence.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute } from "node:path";

import { muxSshAdd } from "./admission.ts";
import { managedConfigCommand } from "./mux.ts";

export type KeyAgentResult = {
  status: "skipped" | "ready" | "unknown" | "unavailable";
  errorCode?: "key_add_failed";
};

const maxEvidence = 256 * 1024;
const trace = [
  "sshconnect.c:maybe_add_key_to_agent():*",
  "sshconnect2.c:input_userauth_pk_ok():*",
  "sshconnect2.c:input_userauth_failure():*",
  "sshconnect2.c:ssh_userauth2():*",
  "sshconnect2.c:userauth_pubkey():*",
].join(",");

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

/**
 * The lines OpenSSH would have written to stderr without `-E`. The requested
 * trace carries the emitting function and process, so dropping tagged and
 * debug-level records leaves the transport diagnostic the user needs.
 */
export function diagnosticLines(log: string | undefined) {
  if (log === undefined) return [];
  return log
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.trim() !== "" &&
        !/^debug[123]: /.test(line) &&
        !/^[\w-]+\.c:[a-z_0-9]+\(\):\d+ \(pid=\d+\): /.test(line),
    );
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
    );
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
  const { code, stdout } = await query(executable, ["-l", "-E", "sha256"], {
    ...process.env,
    LC_ALL: "C",
    SSH_AUTH_SOCK: socket,
  });
  if (code === 2) return { status: "unavailable" };
  if (code === 1 && stdout.trim() === "The agent has no identities.")
    return { status: "reachable", fingerprints: new Set() };
  if (code !== 0) return { status: "unknown" };
  const matches = stdout.matchAll(/^\d+ (SHA256:[A-Za-z0-9+/]{43}) /gm);
  return {
    status: "reachable",
    fingerprints: new Set(Array.from(matches, (m) => m[1])),
  };
}

type AgentPlan = {
  result: KeyAgentResult;
  add: boolean;
  observe?: { socket: string; sshAdd: string; direct: boolean; trace: boolean };
};

type AgentRoute = { argv: string[]; managed: boolean };

async function destinationAgent({ argv, managed }: AgentRoute) {
  const [ssh, ...args] = argv;
  const { code, stdout, stderr } = managed
    ? await query(...managedConfigCommand([ssh, ...agentTraceOptions, ...args]))
    : await query(ssh, ["-vvv", "-G", ...args]);
  const settings = new Map(
    stdout.split(/\r?\n/).map((line) => {
      const space = line.indexOf(" ");
      return [line.slice(0, space), line.slice(space + 1)];
    }),
  );
  const policy = settings.get("addkeystoagent");
  if (code !== 0 || policy === undefined) return;
  // The managed argv supplies -F /dev/null and no retention override.
  const unset =
    ["no", "false"].includes(policy) &&
    (managed || (await unsetPolicy(stderr)));
  const direct = ["proxycommand", "proxyjump"].every((key) =>
    [undefined, "none"].includes(settings.get(key)),
  );
  return { unset, socket: agentSocket(settings.get("identityagent")), direct };
}

export async function planKeyAgent(
  route: AgentRoute,
  explicit: boolean,
  offer?: () => Promise<boolean>,
): Promise<AgentPlan> {
  const skipped: AgentPlan = { result: { status: "skipped" }, add: false };
  const sshAdd = route.managed ? muxSshAdd : "ssh-add";
  if (!explicit) {
    if (!offer) return skipped;
    const candidate = await destinationAgent(route);
    if (
      !candidate?.unset ||
      (await inventory(candidate.socket, sshAdd)).status !== "reachable"
    )
      return skipped;
    if (!(await offer())) return skipped;
  }
  // The prompt may have been open while configuration or reachability changed.
  const effective = await destinationAgent(route);
  if (!effective) return unavailablePlan("unknown");
  const { unset, socket, direct } = effective;
  const agent = await inventory(socket, sshAdd);
  if (agent.status !== "reachable" || !socket)
    return unavailablePlan(agent.status);
  // Probe support before passing LogVerbose to older client versions.
  const trace =
    route.managed ||
    (
      await query(route.argv[0], [
        "-G",
        "-F",
        "/dev/null",
        ...agentTraceOptions,
        "--",
        "localhost",
      ])
    ).code === 0;
  return {
    result: { status: "unknown" },
    add: unset,
    observe: { socket, sshAdd, direct, trace },
  };
}

function unavailablePlan(status: AgentInventory["status"]): AgentPlan {
  return {
    result: { status: status === "unavailable" ? "unavailable" : "unknown" },
    add: false,
  };
}

type AuthenticationTrace = { log: string; pid: number };

function authenticationLines({ log, pid }: AuthenticationTrace) {
  // OpenSSH's LogVerbose tags identify the emitting function and process.
  // Ignore untagged text, including messages that resemble OpenSSH events.
  const lines: string[] = [];
  // The client writes CRLF-delimited records. Ignore embedded LF and a
  // trailing fragment rather than treating either as a new record.
  for (const line of log.split("\r\n").slice(0, -1)) {
    const tag =
      /^(?:debug[123]: )?(sshconnect2?\.c:[a-z_0-9]+)\(\):\d+ \(pid=(\d+)\): (.*)$/.exec(
        line,
      );
    if (tag && Number(tag[2]) === pid) lines.push(`${tag[1]}: ${tag[3]}`);
  }
  return lines;
}

function authenticationEvidence(trace: AuthenticationTrace | undefined) {
  const lines = trace ? authenticationLines(trace) : [];
  // In OpenSSH 9.2 ssh_userauth2 emits the completion after userauth succeeds.
  // Server accepts key is earlier, before the client signs with the key.
  const completed = (line: string) =>
    line.startsWith("sshconnect2.c:ssh_userauth2: Authenticated to ");
  const authenticated = lines.findIndex(completed);
  if (
    authenticated < 0 ||
    authenticated !== lines.findLastIndex(completed) ||
    !lines[authenticated].endsWith(' using "publickey".')
  )
    return { failed: false };
  const before = lines.slice(0, authenticated);
  const attempt = before.slice(
    before.findLastIndex((line) =>
      /^sshconnect2\.c:(?:input_userauth_failure: Authentications that can continue:|userauth_pubkey: (?:Trying private key:|Offering public key:))/.test(
        line,
      ),
    ) + 1,
  );
  const failed = attempt.some(
    (line) =>
      /^sshconnect\.c:maybe_add_key_to_agent: could not add identity to agent: .+ \(-?\d+\)$/.test(
        line,
      ) ||
      line ===
        "sshconnect.c:maybe_add_key_to_agent: no authentication agent, not adding key",
  );
  const partial = before.some((line) =>
    /^sshconnect2\.c:input_userauth_failure: Authenticated using "[^"]+" with partial success\.$/.test(
      line,
    ),
  );
  return {
    failed,
    fingerprint: partial ? undefined : acceptedFingerprint(attempt),
  };
}

function acceptedFingerprint(attempt: string[]) {
  const accepted = attempt.findLast((line) =>
    line.startsWith("sshconnect2.c:input_userauth_pk_ok: Server accepts key:"),
  );
  const match =
    /^sshconnect2\.c:input_userauth_pk_ok: Server accepts key: (.+) (?:RSA|DSA|ECDSA|ED25519) (SHA256:[A-Za-z0-9+/]{43})(?: explicit)?( agent)?$/.exec(
      accepted ?? "",
    );
  // An agent listing includes free-form comments. Require independent client
  // evidence that the identified key was used from, or added to, the agent.
  if (
    match &&
    (match[3] ||
      attempt.includes(
        `sshconnect.c:maybe_add_key_to_agent: identity added to agent: ${match[1]}`,
      ))
  )
    return match[2];
}

export async function finishKeyAgent(
  plan: AgentPlan,
  trace?: AuthenticationTrace,
): Promise<KeyAgentResult> {
  if (!plan.observe) return plan.result;
  const { socket, sshAdd, direct } = plan.observe;
  const agent = await inventory(socket, sshAdd);
  const proof = authenticationEvidence(direct ? trace : undefined);
  const failed = proof.failed;
  if (failed)
    return {
      status: agent.status === "unavailable" ? "unavailable" : "unknown",
      errorCode: "key_add_failed",
    };
  if (agent.status !== "reachable") return { status: agent.status };
  return {
    status:
      proof.fingerprint && agent.fingerprints.has(proof.fingerprint)
        ? "ready"
        : "unknown",
  };
}
