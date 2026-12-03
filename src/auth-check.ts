import { execFile } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { recordAuth } from "./auth-state.ts";
import { taubeChildEnv } from "./home.ts";
import type { BuiltinId } from "./targets.ts";

export const DEFAULT_AUTH_PROBE_TIMEOUT_MS = 30_000;

function probe(
  target: BuiltinId,
  command: string,
  args: string[],
  timeoutMs: number,
) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = execFile(
        command,
        args,
        {
          encoding: "utf8",
          killSignal: "SIGKILL",
          maxBuffer: 128 * 1024,
          windowsHide: true,
          env: { ...taubeChildEnv(), NO_COLOR: "1" },
        },
        (error, stdout, stderr) => {
          clearTimeout(deadline);
          if (error && (error.killed || error.signal || error.code !== 1)) {
            const reason =
              error.code === "ENOENT"
                ? "CLI not found"
                : "status command did not complete";
            reject(
              new Error(`Could not check ${target} authentication: ${reason}.`),
            );
          } else {
            resolve({ code: error ? 1 : 0, stdout, stderr });
          }
        },
      );
      const deadline = setTimeout(() => {
        const invocation = [command, ...args].join(" ");
        reject(
          new Error(
            `Could not check ${target} authentication: \`${invocation}\` did not finish within ${timeoutMs / 1000} s.`,
          ),
        );
        child.kill("SIGKILL");
        // Descendants can keep these pipes open after the direct child exits.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, timeoutMs);
      child.stdin?.end();
    },
  );
}

function jsonObject(output: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(output);
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      return value;
  } catch {
    // An unrecognized response leaves the last observation intact.
  }
}

function authenticated(
  target: BuiltinId,
  code: number,
  stdout: string,
  stderr: string,
) {
  if (target === "claude") {
    const loggedIn = jsonObject(stdout)?.loggedIn;
    if (loggedIn === false || (code === 0 && loggedIn === true))
      return loggedIn;
    return;
  }
  const lines = stripVTControlCharacters(`${stdout}\n${stderr}`)
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[✔✓✗✘×]\s*/u, ""));
  if (target === "grok") {
    // Grok 1.0.97 can report that plan usage is unavailable. Neither that
    // diagnostic nor an unrecognized usage payload establishes a login.
    const report = jsonObject(stdout);
    if (
      code === 0 &&
      report &&
      !("error" in report) &&
      typeof report.authenticated === "boolean"
    )
      return report.authenticated;
    if (
      code === 1 &&
      lines.some((line) =>
        /^(?:error:\s*)?(?:unauthenticated|unauthorized|authentication required|not (?:logged in|authenticated))\b/i.test(
          line,
        ),
      )
    )
      return false;
    return;
  }
  if (
    lines.some((line) =>
      /^(?:not (?:logged in|authenticated)|you are not logged in)\b/i.test(
        line,
      ),
    )
  )
    return false;
  if (code !== 0) return;
  if (lines.some((line) => /^logged in using\s+/i.test(line))) return true;
}

export async function checkAuth(
  target: BuiltinId,
  timeoutMs = DEFAULT_AUTH_PROBE_TIMEOUT_MS,
) {
  const commands: Record<BuiltinId, [string, ...string[]]> = {
    codex: [process.env.CODEX_PATH ?? "codex", "login", "status"],
    claude: ["claude", "auth", "status", "--json"],
    grok: ["grok", "usage", "--json"],
  };
  const [command, ...args] = commands[target];
  const { code, stdout, stderr } = await probe(
    target,
    command,
    args,
    timeoutMs,
  );
  const result = authenticated(target, code, stdout, stderr);
  if (result === undefined)
    throw new Error(
      `Could not determine ${target} authentication from its status command.`,
    );
  return { target, ...(await recordAuth(target, result)) };
}
