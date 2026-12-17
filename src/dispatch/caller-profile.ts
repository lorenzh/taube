// Gates each caller tool independently using the caller's native qualification evidence.
import type {
  CallerTool,
  PermissionMode,
  SessionLauncher,
} from "../contract.ts";

import { briefAvailability } from "./brief-admission.ts";

export const callerTools = ["ask_caller", "progress", "brief"] as const;

export const codexCallerEvidence = {
  "session/new": ["progress", "brief", "ask_caller"],
  "session/load": ["progress"],
} as const satisfies Record<string, readonly CallerTool[]>;

type Profile = {
  name?: string;
  version?: string;
  entryPoint: string;
  protocolVersion: number;
  sdkVersion: string;
  mcpCapabilities?: { acp?: boolean; http?: boolean; sse?: boolean } | null;
  launcher: SessionLauncher;
  installedRegistryId?: string;
  permissionMode?: PermissionMode;
  installedOnly?: boolean;
  remote?: boolean;
  workflow?: boolean;
  allowances?: readonly string[];
  mode?: string;
  model?: string;
  effort?: string;
  acceptEdits?: boolean;
};

const codexObservedDelayMs = 75_000;

export function qualifiedQuestionBudget(profile: Profile) {
  const { launcher, mcpCapabilities: mcp } = profile;
  if (
    profile.entryPoint !== "session/new" ||
    launcher.source !== "registry-install" ||
    launcher.args.length ||
    Object.keys(launcher.defaults ?? {}).length ||
    profile.mode ||
    profile.model ||
    profile.effort ||
    profile.acceptEdits !== undefined ||
    mcp?.acp !== true ||
    mcp.http !== true ||
    mcp.sse !== false
  )
    return 0;
  return Math.min(15_000, codexObservedDelayMs - 5_000);
}

// Exact-profile measurements are added here only after native qualification.
const briefMeasurements: Readonly<Record<string, number>> = {};

export function qualifiedCallerTools(
  profile: Profile,
  brief = "",
  measured = briefMeasurements[profile.entryPoint],
): readonly CallerTool[] {
  const { launcher } = profile;
  if (
    !profile.installedOnly ||
    profile.sdkVersion !== "1.9.0" ||
    profile.protocolVersion !== 1 ||
    launcher.source !== "registry-install" ||
    profile.installedRegistryId !== "codex-acp" ||
    launcher.version !== "2.15.0" ||
    profile.version !== "2.15.0" ||
    profile.name !== "@agentclientprotocol/codex-acp" ||
    profile.permissionMode !== "caller" ||
    profile.remote ||
    profile.workflow ||
    profile.allowances?.length
  )
    return [];
  if (!Object.hasOwn(codexCallerEvidence, profile.entryPoint)) return [];
  const evidence =
    codexCallerEvidence[profile.entryPoint as keyof typeof codexCallerEvidence];
  if (!evidence) return [];
  return evidence.filter(
    (tool) =>
      tool === "progress" ||
      (tool === "ask_caller" && qualifiedQuestionBudget(profile) > 0) ||
      (tool === "brief" && briefAvailability(brief, measured) === null),
  );
}

export function qualifiedBriefReason(profile: Profile, brief: string) {
  const measured = briefMeasurements[profile.entryPoint];
  if (!qualifiedCallerTools(profile, brief, measured).includes("progress"))
    return "unverified_profile";
  return briefAvailability(brief, measured) ?? "unverified_profile";
}
