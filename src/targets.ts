import { isAbsolute, join, resolve } from "node:path";
import {
  executableOnPath,
  parseArgv,
  readAgentConfig,
  resolveAdapter,
} from "./adapter.ts";
import { readAuth } from "./auth-state.ts";
import { taubeHome } from "./home.ts";

export const builtinTargets = [
  {
    id: "codex",
    profile: "codex",
    launcher: "codex-acp",
    effortOption: "reasoning_effort",
  },
  {
    id: "claude",
    profile: "claude",
    launcher: "claude-agent-acp",
    effortOption: "effort",
  },
  {
    id: "grok",
    profile: "grok-build",
    launcher: "grok",
    effortOption: "reasoning_effort",
  },
] as const;

export type BuiltinId = (typeof builtinTargets)[number]["id"];
export type Target = {
  id: string;
  profile: string;
  launcher: string;
  effortOption?: string;
  argv?: [string, ...string[]];
  configError?: string;
};

async function configuredTargets(): Promise<Target[]> {
  const path = join(taubeHome(), "config.json");
  const agents = await readAgentConfig(path);
  return Object.entries(agents ?? {}).map(([id, agent]) => {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id))
      throw new Error(`Invalid target ID in ${path}: ${JSON.stringify(id)}.`);
    if (
      builtinTargets.some((target) => target.id === id || target.profile === id)
    )
      throw new Error(`Target ID ${id} is reserved in ${path}.`);
    try {
      const argv = parseArgv(agent, id, path);
      if (/[\\/]/.test(argv[0]) && !isAbsolute(argv[0]))
        throw new Error(
          `Use an absolute executable path or a PATH command for ${id}.`,
        );
      return { id, profile: id, launcher: argv[0], argv };
    } catch (error) {
      return {
        id,
        profile: id,
        launcher: id,
        configError: (error as Error).message,
      };
    }
  });
}

export async function findTarget(
  id: string | undefined,
): Promise<Target | undefined> {
  if (!id) return;
  return (
    builtinTargets.find((target) => target.id === id) ??
    (await configuredTargets()).find((target) => target.id === id)
  );
}

export async function surfaces(probe?: {
  cwd?: string;
  signal: AbortSignal;
  target?: Target;
}) {
  const discovery = probe ? await import("./model-discovery.ts") : null;
  const cwd = resolve(probe?.cwd ?? ".");
  const selected: Target[] = probe?.target
    ? [probe.target]
    : [...builtinTargets, ...(await configuredTargets())];
  const entries = await Promise.all(
    selected.map(async (target) => {
      const { id, profile, effortOption, launcher } = target;
      const onPath = Boolean(executableOnPath(launcher, Boolean(target.argv)));
      const auth = await readAuth(id);
      const { source, ...models } = discovery
        ? await discovery.discoverModels(target, cwd, probe?.signal)
        : await resolveAdapter(target, cwd).then(
            ({ source }) => ({ source }),
            () => ({ source: "unavailable" as const }),
          );
      return {
        id,
        profile,
        effortOption,
        launcher: { command: launcher, onPath, source },
        ...(target.configError && { configError: target.configError }),
        ...auth,
        ...models,
      };
    }),
  );
  return { targets: entries };
}
