// Plan workflow permissions and bind the local launcher at the dispatch boundary.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { editModeId, mappedAdapter } from "../adapter-mode.ts";
import type { SessionLauncher } from "../contract.ts";
import { DispatchError } from "../dispatch-error.ts";
import {
  installedTarget,
  workflowInstalledAdapter,
} from "../installed-target.ts";
import type { Fields, Problem } from "../workflow-format.ts";

export type Grants = { edits?: boolean; callerPermissions?: boolean };
export type Mode = { edits: boolean; callerPermissions: boolean };
export function promptMode(grants: Grants, readOnly: boolean): Mode {
  return {
    edits: !readOnly && grants.edits === true,
    callerPermissions: !readOnly && grants.callerPermissions === true,
  };
}

export function childGrants(parent: Grants, step: Fields) {
  return promptMode(parent, step.readOnly !== false);
}

export type LauncherBinding = {
  target: string;
  registryId?: string;
  launcher: SessionLauncher;
};
export type CheckedMode = LauncherBinding & Mode & { native?: string };

export async function launcherEligibility(
  target: string,
  cwd: string,
  futureCheckout: boolean,
): Promise<{ binding: LauncherBinding } | { deferred: string }> {
  const entry = await installedTarget(target, cwd);
  const adapter = await workflowInstalledAdapter(entry, cwd, futureCheckout);
  if (!adapter.launcher) return { deferred: adapter.deferred } as const;
  return {
    binding: {
      target,
      registryId: entry.registryId,
      launcher: JSON.parse(JSON.stringify(adapter.launcher)) as SessionLauncher,
    },
  };
}

export function modeProblem(
  step: string,
  target: string,
  { edits, source }: { edits: boolean; source: string },
  detail: string,
) {
  const action = edits
    ? "Restore the checked executable or choose an installed adapter that supports edits-on."
    : "Choose a locally installed adapter with a trusted edits-off mapping for read-only access.";
  return `${step} (${target}, edits-${edits ? "on" : "off"}, launcher provenance: ${source}): ${detail.replace(/\.$/, "")}. ${action}`;
}

export function modeFailure(message: string) {
  return new DispatchError(message, { code: "mode_unavailable" });
}

export class WorkflowPreflightFailure extends DispatchError {
  readonly problems: Problem[];

  constructor(problems: [Problem, ...Problem[]]) {
    super(problems[0].message, { code: "mode_unavailable" });
    this.problems = problems;
  }
}

export function supportsMode(binding: LauncherBinding, mode: Mode) {
  return (
    mode.edits ||
    !!editModeId(
      mappedAdapter(binding.registryId, binding.launcher.source),
      false,
    )
  );
}

export function sameLauncher(
  binding: LauncherBinding,
  launcher: SessionLauncher | undefined,
  registryId: string | null | undefined,
) {
  if (
    !launcher ||
    binding.registryId !== (launcher.registryId ?? registryId ?? undefined)
  )
    return false;
  const { registryId: _, ...argv } = launcher;
  return (
    launcher.registryId !== null && isDeepStrictEqual(binding.launcher, argv)
  );
}

export function launcherFingerprint(binding: LauncherBinding) {
  return createHash("sha256")
    .update(JSON.stringify([binding.registryId, binding.launcher]))
    .digest("hex");
}

export function workflowModeEnvelope(
  dispatcher?: string | null,
  requestId?: string,
) {
  if (
    process.env.TAUBE_WORKFLOW_STEP &&
    dispatcher &&
    requestId &&
    process.env.TAUBE_WORKFLOW_ATTEMPT_OWNER === `${dispatcher}/${requestId}`
  )
    return process.env.TAUBE_WORKFLOW_MODE;
}

const modeKey = (mode: Mode) =>
  `${Number(mode.edits)}${Number(mode.callerPermissions)}`;

export class WorkflowModes {
  private launchers = new Map<string, LauncherBinding>();
  private checked = new Map<string, Set<string>>();

  add(binding: LauncherBinding, mode: Mode) {
    const { target } = binding;
    this.launchers.set(target, binding);
    const modes = this.checked.get(target) ?? new Set<string>();
    modes.add(modeKey(mode));
    this.checked.set(target, modes);
  }

  get(target: string, mode: Mode, step: string): CheckedMode {
    const binding = this.launchers.get(target);
    if (!binding || !this.checked.get(target)?.has(modeKey(mode)))
      throw modeFailure(
        modeProblem(
          step,
          target,
          { ...mode, source: binding?.launcher.source ?? "unresolved" },
          "no checked launcher for this permission combination",
        ),
      );
    return { ...binding, ...mode };
  }
}
