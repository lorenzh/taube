import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  executableOnPath,
  parseArgv,
  readAgentConfig,
  resolveAdapter,
} from "./adapter.ts";
import { readAuth } from "./auth-state.ts";
import { taubeHome } from "./home.ts";
import {
  type Registration,
  registration,
  registrationForListing,
  registrations,
} from "./install.ts";
import {
  detectPathAdapter,
  indexPathExecutables,
  type PathAdapter,
} from "./path-adapter.ts";
import { catalog, type Manifest } from "./registry.ts";

// Legacy CLI IDs, worktree profiles, and offline launcher compatibility.
export const builtinTargets = [
  {
    id: "codex",
    registryId: "codex-acp",
    profile: "codex",
    launcher: "codex-acp",
    legacyNpx: "@agentclientprotocol/codex-acp@1.13.1",
    pathArgs: [],
    effortOption: "reasoning_effort",
  },
  {
    id: "claude",
    registryId: "claude-acp",
    profile: "claude",
    launcher: "claude-agent-acp",
    legacyNpx: "@agentclientprotocol/claude-agent-acp@0.95.0",
    pathArgs: [],
    effortOption: "effort",
  },
  {
    id: "grok",
    registryId: "grok-build",
    profile: "grok-build",
    launcher: "grok",
    pathArgs: ["agent", "stdio"],
    effortOption: "reasoning_effort",
  },
] as const;

export type BuiltinId = (typeof builtinTargets)[number]["id"];
export type Target = {
  id: string;
  profile: string;
  launcher: string;
  legacyNpx?: string;
  pathArgs?: readonly string[];
  effortOption?: string;
  registryId?: string;
  manifest?: Manifest;
  detected?: PathAdapter;
  installation?: Registration["installation"];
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

async function registryTarget(
  { id, manifest, installation, configError }: Registration,
  legacyNpx?: string,
  lookup?: Awaited<ReturnType<typeof indexPathExecutables>>,
): Promise<Target> {
  const compat = builtinTargets.find((t) => t.registryId === id);
  const detected = manifest
    ? await detectPathAdapter(manifest, lookup)
    : undefined;
  return {
    ...compat,
    legacyNpx,
    id: compat?.id ?? id,
    profile: compat?.profile ?? id,
    registryId: id,
    manifest,
    installation,
    configError,
    detected,
    launcher: detected?.name ?? compat?.launcher ?? id,
  };
}

export async function findTarget(
  id: string | undefined,
  { forListing = false } = {},
): Promise<Target | undefined> {
  if (!id || !/^[a-z0-9][a-z0-9_-]*$/.test(id)) return;
  const alias: Target | undefined = builtinTargets.find((t) => t.id === id);
  if (!alias) {
    const manual = (await configuredTargets()).find((t) => t.id === id);
    if (manual) return manual;
  }
  const registryId = alias?.registryId ?? id;
  const selected = await (forListing ? registrationForListing : registration)(
    registryId,
  );
  if (selected) return registryTarget(selected);
  const legacy = alias ?? builtinTargets.find((t) => t.registryId === id);
  const { agents } = await catalog({ forDispatch: !forListing });
  const entry = agents.find((e) => e.id === registryId);
  if (entry) {
    const target = await registryTarget(
      { id: entry.id, manifest: entry },
      alias?.legacyNpx,
    );
    if (target.detected || legacy) return target;
  }
  return alias ?? (legacy && { ...legacy, legacyNpx: undefined });
}

export async function surfaces(probe?: {
  cwd?: string;
  signal: AbortSignal;
  target?: Target;
}) {
  const discovery = probe ? await import("./model-discovery.ts") : null;
  const cwd = resolve(probe?.cwd ?? ".");
  let registryWarning: string | undefined;
  const selected = new Map<string, Target>();
  if (probe?.target) selected.set(probe.target.id, probe.target);
  else {
    for (const t of builtinTargets) selected.set(t.id, t);
    for (const record of await registrations()) {
      const target = await registryTarget(record);
      selected.set(target.id, target);
    }
    for (const t of await configuredTargets())
      selected.set(t.id, {
        ...selected.get(t.id),
        configError: undefined,
        ...t,
      });
    const index = await catalog();
    registryWarning = index.warning;
    const lookup = index.agents.length
      ? await indexPathExecutables()
      : undefined;
    const available = await Promise.all(
      index.agents.map(async (manifest) => {
        const compat: Target | undefined = builtinTargets.find(
          (t) => t.registryId === manifest.id,
        );
        const local = selected.get(compat?.id ?? manifest.id);
        if (local && local !== compat) return;
        if (!compat && builtinTargets.some((t) => t.id === manifest.id)) return;
        const target = await registryTarget(
          { id: manifest.id, manifest },
          compat?.legacyNpx,
          lookup,
        );
        if (target.detected || compat) return target;
      }),
    );
    const discovered = available
      .filter((target) => target !== undefined)
      .sort(
        (a, b) =>
          Number(b.id === b.detected?.name) - Number(a.id === a.detected?.name),
      );
    for (const target of discovered) {
      // The registry can publish two IDs for the same installed distribution.
      const duplicate =
        !selected.has(target.id) &&
        target.detected &&
        [...selected.values()].some(
          (existing) =>
            existing.detected?.command === target.detected?.command &&
            isDeepStrictEqual(
              existing.manifest?.distribution,
              target.manifest?.distribution,
            ),
        );
      if (!duplicate) selected.set(target.id, target);
    }
  }
  const entries = await Promise.all(
    [...selected.values()].map(async (target) => {
      const { id, profile, effortOption, launcher } = target;
      const onPath =
        target.argv || target.pathArgs
          ? Boolean(executableOnPath(launcher, true))
          : Boolean(target.detected);
      const auth = await readAuth(id);
      const { source, ...models } = discovery
        ? await discovery.discoverModels(target, cwd, probe?.signal)
        : await resolveAdapter(target, cwd).then(
            ({ source, installedVersion }) => ({
              source,
              ...(installedVersion && { installedVersion }),
            }),
            () => ({ source: "unavailable" as const }),
          );
      return {
        id,
        profile,
        effortOption,
        ...(target.manifest && { registry: target.manifest }),
        launcher: { command: launcher, onPath, source },
        ...(target.configError && { configError: target.configError }),
        ...auth,
        ...models,
      };
    }),
  );
  return { targets: entries, ...(registryWarning && { registryWarning }) };
}
