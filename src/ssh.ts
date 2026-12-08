import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { HostConfig } from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
async function sshArgs(
  config: HostConfig,
  argv: string[],
  env: Record<string, string>,
) {
  const directory = join(taubeHome(), "ssh");
  const path = join(
    directory,
    createHash("sha256").update(config.ssh).digest("hex").slice(0, 20),
  );
  const options = ["BatchMode=yes", "ConnectTimeout=3"];
  if (Buffer.byteLength(path) + 17 > (process.platform === "linux" ? 107 : 103))
    options.push("ControlMaster=no", "ControlPath=none");
  else {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    options.push(
      "ControlMaster=auto",
      `ControlPath="${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`,
      "ControlPersist=60",
    );
  }
  const vars = Object.entries(env).map(([k, v]) => `${k}=${quote(v)}`);
  return [
    ...options.flatMap((o) => ["-o", o]),
    "--",
    config.ssh,
    [...vars, ...[...(config.command ?? ["taube"]), ...argv].map(quote)].join(
      " ",
    ),
  ];
}
function sshError(code: number | null, stderr: string) {
  if (code === 255 && /Permission denied \(/.test(stderr))
    return "auth_required";
  return `unreachable: ${stderr.trim() || `ssh exited ${code}`}`;
}
async function probeCommand(
  config: HostConfig,
  argv: string[],
  env: Record<string, string>,
  deadline: number,
) {
  const child = spawn("ssh", await sshArgs(config, argv, env), {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const timer = setTimeout(
    () => {
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      } else child.kill("SIGKILL");
    },
    Math.max(1, deadline - Date.now()),
  );
  try {
    const [stdout, stderr, code] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      new Promise<number | null>((resolve, reject) =>
        child.once("error", reject).once("close", resolve),
      ),
    ]);
    return { code, stderr, stdout };
  } finally {
    clearTimeout(timer);
  }
}
export async function sshProbe(config: HostConfig, tracking: string[]) {
  const deadline = Date.now() + 3000;
  const r = await probeCommand(
    config,
    ["host-info", "--json"],
    tracking.length ? { TAUBE_TRACK_SESSIONS: JSON.stringify(tracking) } : {},
    deadline,
  );
  if (r.code === 0) return r.stdout;
  // Releases before host protocol 1 reject host-info at command lookup.
  if (r.code === 1 && /taube: Expected .*See taube --help/.test(r.stderr)) {
    const version = await probeCommand(config, ["--version"], {}, deadline);
    if (version.code === 0)
      return JSON.stringify({
        protocolVersion: 0,
        taubeVersion: version.stdout.trim(),
      });
  }
  throw new Error(sshError(r.code, r.stderr || "probe timeout"));
}
function tag(value: unknown, host: string, turn: boolean): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => tag(v, host, false));
  const obj = value as Record<string, unknown>;
  if (turn || "sessionId" in obj || ("id" in obj && "status" in obj))
    obj.host = host;
  if (obj.queue && typeof obj.queue === "object" && "pool" in obj.queue)
    obj.queue.pool = host;
  for (const key of [
    "session",
    "sessions",
    "participants",
    "pending",
    "completed",
    "results",
  ])
    if (obj[key]) obj[key] = tag(obj[key], host, false);
  return obj;
}
type Receive = (value: unknown) => Promise<unknown>;
async function relayOutput(
  stdout: Readable,
  format: "raw" | "json" | "lines",
  host: string,
  argv: string[],
  receive?: Receive,
) {
  if (format === "raw") {
    stdout.pipe(process.stdout, { end: false });
    return;
  }
  const emit = async (s: string) => {
    if (!s.trim()) return;
    const tagged = tag(
      JSON.parse(s),
      host,
      argv[0] === "sessions" && argv[1] === "turns",
    );
    const value = receive ? await receive(tagged) : tagged;
    if (value !== undefined) console.log(JSON.stringify(value));
  };
  if (format === "json") await emit(await text(stdout));
  else
    for await (const line of createInterface({ input: stdout }))
      await emit(line);
}

export async function relay(
  config: HostConfig,
  host: string,
  argv: string[],
  env: Record<string, string>,
  format: "raw" | "json" | "lines",
  file?: string,
  receive?: Receive,
) {
  const args = await sshArgs(config, argv, env);
  const input = file === undefined ? undefined : await open(file);
  const child = spawn("ssh", args, {
    stdio: [input?.fd ?? "inherit", "pipe", "pipe"],
  });
  const done = new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  const stdout = child.stdout;
  if (!stdout || !child.stderr) throw new Error("Missing SSH output pipes");
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-8192);
    process.stderr.write(chunk);
  });
  const stop = () => child.kill();
  process.stdout.once("close", stop);

  try {
    const [code] = await Promise.all([
      done,
      relayOutput(stdout, format, host, argv, receive),
    ]);
    if (code === 255) throw new Error(sshError(code, diagnostic));
    return code ?? 1;
  } finally {
    process.stdout.off("close", stop);
    if (child.exitCode === null) child.kill();
    await input?.close();
  }
}
