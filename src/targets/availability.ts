// Normalize launch evidence for surfaces and protocol 1 host adapters.
import { type AuthEvidence, authEvidence } from "../auth-state.ts";
import type { SessionLauncher } from "../contract.ts";

export type LauncherSource = SessionLauncher["source"] | "unavailable";
const routes = {
  "user-config": "installed",
  "worktree-override": "installed",
  path: "installed",
  "registry-install": "installed",
  managed: "installed",
  "pinned-npx": "npx",
  npx: "npx",
  uvx: "uvx",
  unavailable: "install-required",
} as const satisfies Record<LauncherSource, string>;

type Evidence = {
  availability: (typeof routes)[LauncherSource];
  launcherSource: LauncherSource;
  installedOnlyEligible: boolean;
};

export type HostAdapter = {
  id: string;
  available: boolean;
  authenticated: boolean | null;
  launchError?: string;
} & Partial<Evidence> &
  Partial<Omit<AuthEvidence, "errorCode">> & {
    errorCode?: AuthEvidence["errorCode"] | "adapter_missing";
  };

export function availability(source: LauncherSource) {
  const status = routes[source];
  return { availability: status, available: status !== "install-required" };
}

export function compactAdapter(
  surface: {
    id: string;
    launcher: { source: LauncherSource };
    installedOnlyEligible: boolean;
    authenticated: boolean | null;
    checkedAt: string | null;
    launchError?: string;
  } & Partial<AuthEvidence>,
) {
  return {
    id: surface.id,
    ...availability(surface.launcher.source),
    launcherSource: surface.launcher.source,
    installedOnlyEligible: surface.installedOnlyEligible,
    ...authEvidence(surface),
    ...(surface.launchError && { launchError: surface.launchError }),
  };
}

// A legacy login bit may be unchecked. Only the original fields survive
// missing or inconsistent evidence, never authority to run an operation.
export function readHostAdapter(input: HostAdapter): HostAdapter {
  const {
    id,
    available,
    authenticated,
    launcherSource,
    installedOnlyEligible,
  } = input;
  const { errorCode: _, ...auth } = input;
  const legacy = {
    id,
    available,
    ...(input.authState === undefined && input.checkStatus === undefined
      ? { authenticated }
      : authEvidence(auth)),
    ...(typeof input.launchError === "string" && {
      launchError: input.launchError,
    }),
  };
  if (
    launcherSource === undefined &&
    input.availability === undefined &&
    installedOnlyEligible === undefined
  )
    return legacy;
  if (
    typeof launcherSource === "string" &&
    Object.hasOwn(routes, launcherSource)
  ) {
    const expected = availability(launcherSource);
    if (
      expected.available === available &&
      expected.availability === input.availability &&
      typeof installedOnlyEligible === "boolean" &&
      (!installedOnlyEligible || expected.availability === "installed")
    ) {
      return { ...legacy, ...expected, launcherSource, installedOnlyEligible };
    }
  }
  return {
    ...legacy,
    launchError: `Incomplete or inconsistent launcher evidence for ${id}. Refresh host-info on the receiver.`,
  };
}
