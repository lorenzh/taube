import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  launcherExecutable,
  planAdapter,
  readAgentConfig,
  resolveAdapter,
} from "./adapter.ts";
import type { SessionLauncher } from "./contract.ts";
import { DispatchError } from "./dispatch-error.ts";
import { targetIdPattern } from "./registry-overlay.ts";
import { errorMessage } from "./shared/errors.ts";
import type { LauncherSource } from "./targets/availability.ts";
import { findTarget, type Target } from "./targets.ts";

export async function installedTarget(id: string, cwd: string) {
  const target = await findTarget(id, { tolerateBrokenReceipt: true });
  if (target) return target;
  if (targetIdPattern.test(id)) {
    const agents = await readAgentConfig(resolve(cwd, ".acpxrc.json"));
    if (agents && Object.hasOwn(agents, id)) return { id, launcher: id };
  }
  throw new DispatchError(`Unknown target ${id}.`, { code: "target_unknown" });
}

function unavailable(target: Target, detail: string) {
  const id = target.registryId ?? target.id;
  const hint = target.manifest?.distribution.npx
    ? `Run taube install ${id} npx or configure executable argv.`
    : target.manifest?.distribution.binary
      ? `Run taube install ${id} binary or configure executable argv.`
      : "Install a matching adapter or configure executable argv.";
  return new DispatchError(`${target.id}: ${detail}. ${hint}`, {
    code: "target_not_installed",
  });
}

function checkedLauncher(
  target: Target,
  cwd: string,
  launcher: SessionLauncher,
) {
  switch (launcher.source) {
    case "path":
      if (
        !target.detected?.verified ||
        target.detected.command !== launcher.command
      )
        throw unavailable(
          target,
          "PATH executable ownership could not be verified",
        );
      break;
    case "worktree-override":
    case "user-config":
    case "managed":
    case "registry-install":
      break;
    default:
      throw unavailable(target, "launcher requires a package runner");
  }
  const command = launcherExecutable(launcher.command, cwd);
  if (!command)
    throw unavailable(target, `missing executable ${launcher.command}`);
  return { ...launcher, command };
}

export async function recheckInstalledLauncher(
  target: Target,
  cwd: string,
  launcher: SessionLauncher,
) {
  // A queued run may start after the PATH claimant or executable changes.
  if (launcher.source === "path") {
    const latest = await findTarget(target.typedId ?? target.id, {
      tolerateBrokenReceipt: true,
    });
    if (!latest) throw unavailable(target, "PATH installation disappeared");
    target = latest;
  }
  checkedLauncher(target, cwd, launcher);
}

// A recorded launcher or override cannot create this identity. The caller must
// already hold the ID selected by the installed resolver.
export async function currentInstalledRegistryIdentity(
  id: string | undefined,
  launcher: SessionLauncher,
) {
  if (!id || (launcher.registryId !== undefined && launcher.registryId !== id))
    return;
  const { registrationForListing } = await import("./install.ts");
  const receipt = await registrationForListing(id);
  const installation = receipt?.installation;
  if (!installation || receipt.configError) return;
  const expected = {
    source: installation.managed ? "managed" : "registry-install",
    command: installation.command,
    args: installation.args,
    version: installation.version,
    defaults: installation.env,
    binDirectory: installation.binDirectory,
  };
  const { source, command, args, version, defaults, binDirectory } = launcher;
  if (
    isDeepStrictEqual(expected, {
      source,
      command,
      args,
      version,
      defaults,
      binDirectory,
    })
  )
    return id;
}

export async function installedAdapter(
  target: Target,
  cwd: string,
  recorded?: SessionLauncher,
  sourceRegistryId?: string,
) {
  try {
    const adapter = await resolveAdapter(target, cwd, {
      localOnly: true,
      recorded,
    });
    const launcher = checkedLauncher(target, cwd, adapter.launcher);
    const authority =
      target.installation &&
      (!recorded || sourceRegistryId === target.registryId)
        ? target.registryId
        : undefined;
    const installedRegistryId = await currentInstalledRegistryIdentity(
      authority,
      launcher,
    );
    return {
      ...adapter,
      command: launcher.command,
      launcher,
      installedRegistryId,
    };
  } catch (error) {
    if (error instanceof DispatchError) throw error;
    throw unavailable(
      target,
      error instanceof Error ? error.message : String(error),
    );
  }
}

type Inspection = {
  source: LauncherSource;
  worktreeCommand?: string;
  registryCommand?: string;
  installedVersion?: string;
  installedOnlyEligible: boolean;
  launchError?: string;
};

// Use the selected launcher for both checks. A model probe can materialize it
// or change the worktree before a second lookup.
export function inspectPlan(
  target: Target,
  cwd: string,
  plan: Awaited<ReturnType<typeof planAdapter>>,
): Inspection {
  if ("manifest" in plan)
    return {
      source: plan.source,
      registryCommand: plan.command,
      installedOnlyEligible: false,
    };
  const { source, installedVersion, registryCommand } = plan;
  const worktreeCommand =
    source === "worktree-override" ? plan.command : undefined;
  const installedOnlyEligible =
    source !== "npx" &&
    source !== "uvx" &&
    (source !== "path" || plan.verified === true);
  if (installedOnlyEligible) {
    try {
      checkedLauncher(target, cwd, plan.launcher);
    } catch (error) {
      return {
        source: "unavailable",
        worktreeCommand,
        installedOnlyEligible: false,
        launchError: errorMessage(error),
      };
    }
  }
  return {
    source,
    worktreeCommand,
    registryCommand,
    installedVersion,
    installedOnlyEligible,
  };
}

export async function inspectAdapter(
  target: Target,
  cwd: string,
): Promise<Inspection> {
  try {
    // Without a directory we cannot rule out a higher priority worktree override.
    if (!target.argv && !(await stat(cwd)).isDirectory())
      throw new Error(`Cannot inspect launcher overrides in ${cwd}.`);
    return inspectPlan(target, cwd, await planAdapter(target, cwd));
  } catch (error) {
    return {
      source: "unavailable",
      installedOnlyEligible: false,
      launchError: errorMessage(error),
    };
  }
}
