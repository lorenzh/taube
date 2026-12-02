import { resolve } from "node:path";
import { executableOnPath, resolveAdapter } from "./adapter.ts";
import { readAuth } from "./auth-state.ts";

export const targets = [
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

export type Target = (typeof targets)[number];

export async function surfaces(probe?: {
  cwd?: string;
  signal: AbortSignal;
  efforts?: boolean;
  target?: Target;
}) {
  async function discover(target: Target, cwd: string) {
    if (probe?.efforts) {
      const { getInventory } = await import("./auto/inventory.ts");
      return (
        await getInventory(target, cwd, { refresh: true, signal: probe.signal })
      ).discovery;
    }
    if (probe) {
      const { discoverModels } = await import("./model-discovery.ts");
      return discoverModels(target, cwd, probe.signal);
    }
    return resolveAdapter(target, cwd).then(
      ({ source }) => ({ source }),
      () => ({ source: "unavailable" as const }),
    );
  }
  const cwd = resolve(probe?.cwd ?? ".");
  const selected = probe?.target ? [probe.target] : targets;
  const entries = await Promise.all(
    selected.map(async (target) => {
      const { id, profile, effortOption, launcher } = target;
      const onPath = Boolean(executableOnPath(launcher));
      const auth = await readAuth(id);
      const { source, ...models } = await discover(target, cwd);
      return {
        id,
        profile,
        effortOption,
        launcher: { command: launcher, onPath, source },
        ...auth,
        ...models,
      };
    }),
  );
  return { targets: entries };
}
