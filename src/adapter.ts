import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import {
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { taubeChildEnv } from "./home.ts";
import type { Target } from "./targets.ts";

// Pinned fallback releases for adapters missing from PATH.
const packages = {
  codex: "@agentclientprotocol/codex-acp@1.13.1",
  claude: "@agentclientprotocol/claude-agent-acp@0.95.0",
} as const;

export function executableOnPath(command: string, configured = false) {
  const extensions =
    process.platform === "win32" && !(configured && extname(command))
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
      : [""];
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (configured && !isAbsolute(directory) && !isAbsolute(command)) continue;
    for (const extension of extensions) {
      const candidate = resolve(directory, command + extension);
      try {
        accessSync(candidate, fsConstants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readAgentConfig(path: string) {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  let config: unknown;
  try {
    config = JSON.parse(source);
  } catch (cause) {
    throw new Error(`Invalid JSON in ${path}`, { cause });
  }
  if (!isRecord(config)) throw new Error(`Expected an object in ${path}`);
  const { agents } = config;
  if (agents === undefined) return;
  if (!isRecord(agents))
    throw new Error(`Expected an agents object in ${path}`);
  return agents;
}

export function parseArgv(agent: unknown, profile: string, path: string) {
  if (!isRecord(agent) || Object.keys(agent).some((key) => key !== "argv")) {
    throw new Error(
      `The direct adapter accepts only agents.${profile}.argv in ${path}`,
    );
  }
  const { argv } = agent;
  if (
    !Array.isArray(argv) ||
    !argv.every((arg) => typeof arg === "string" && !arg.includes("\0")) ||
    !argv[0]?.trim()
  ) {
    throw new Error(
      `agents.${profile}.argv in ${path} requires a command and string arguments`,
    );
  }
  return argv as [string, ...string[]];
}

function requiresWindowsShell(command: string) {
  return process.platform === "win32" && /\.(bat|cmd)$/i.test(command);
}

async function packageLauncher(spec: string, launcher: string) {
  const npx = executableOnPath("npx");
  if (!npx) throw new Error(`Install ${launcher} or put npx on PATH.`);

  const args = ["--yes", "--package", spec, "--", launcher];
  if (!requiresWindowsShell(npx)) return { command: npx, args };

  // Standard Windows npm installs place the JS entry point beside the npx shim.
  const entry = join(dirname(npx), "node_modules", "npm", "bin", "npx-cli.js");
  try {
    await access(entry);
  } catch (cause) {
    throw new Error(
      `Could not find npx-cli.js beside ${npx}. Install ${launcher} as a native executable.`,
      { cause },
    );
  }
  return { command: process.execPath, args: [entry, ...args] };
}

export type Adapter = {
  source: "user-config" | "worktree-override" | "path" | "pinned-npx";
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
};

export async function resolveAdapter(
  target: Target,
  cwd: string,
): Promise<Adapter> {
  const codexPath =
    target.id === "codex" && process.env.CODEX_PATH === undefined
      ? executableOnPath("codex")
      : undefined;
  const env = {
    ...taubeChildEnv(),
    ...(codexPath && { CODEX_PATH: codexPath }),
  };

  if (target.configError) throw new Error(target.configError);
  const path = join(cwd, ".acpxrc.json");
  const agents = target.argv ? undefined : await readAgentConfig(path);
  const override =
    target.argv ??
    (agents && Object.hasOwn(agents, target.profile)
      ? parseArgv(agents[target.profile], target.profile, path)
      : undefined);
  if (override) {
    const [executable, ...args] = override;
    const command = target.argv
      ? executableOnPath(executable, true)
      : executable;
    if (!command)
      throw new Error(
        `Cannot find an executable for configured target ${target.id}. Check agents.${target.id}.argv and PATH.`,
      );
    if (requiresWindowsShell(command))
      throw new Error(
        "On Windows, set the adapter command to a native executable or an interpreter.",
      );
    return {
      source: target.argv ? "user-config" : "worktree-override",
      command,
      args,
      env,
    };
  }

  const command = executableOnPath(target.launcher);
  if (target.id === "codex" || target.id === "claude") {
    if (command && !requiresWindowsShell(command))
      return { source: "path", command, args: [], env };
    return {
      source: "pinned-npx",
      ...(await packageLauncher(packages[target.id], target.launcher)),
      env,
    };
  }
  if (!command)
    throw new Error(`Install ${target.launcher} and put it on PATH.`);
  if (requiresWindowsShell(command))
    throw new Error(
      `Install ${target.launcher} as a native Windows executable.`,
    );

  return { source: "path", command, args: ["agent", "stdio"], env };
}
