// Resolve selections and check the bounded set of workflow launcher modes.
import { DispatchError } from "../dispatch-error.ts";
import { UnavailableLauncher } from "../installed-target.ts";
import { errorMessage } from "../shared/errors.ts";
import { type Fields, fields, type Problem } from "../workflow-format.ts";
import {
  childGrants,
  type Grants,
  launcherEligibility,
  type Mode,
  modeProblem,
  promptMode,
  supportsMode,
  WorkflowModes,
} from "./modes.ts";
import { effectiveStep, type Prompt, type Selections } from "./selections.ts";

type Report = {
  targets: string[];
  problems: Problem[];
  warnings: string[];
};
type Context = {
  cwd: string;
  allowed?: string[];
  grants?: Grants;
  futureCheckout?: boolean;
  skipModes?: boolean;
  checked?: WorkflowModes;
};

type Requirement = { agent: string; path: string; mode: Mode };

export async function resolveTargets(
  selections: Selections,
  values: Record<string, string>,
  result: Report,
  context: Context,
) {
  const effectiveSteps = new Map<Fields, Fields>();
  const modes = new WorkflowModes();
  if (result.problems.length) return { effectiveSteps, modes };
  const requirements = collect(selections, values, result, {
    ...context,
    effectiveSteps,
  });
  if ((!context.skipModes || context.checked) && !result.problems.length)
    await checkModes(requirements, result, context, modes);
  return { effectiveSteps, modes };
}

function collect(
  selections: Selections,
  values: Record<string, string>,
  result: Report,
  context: Context & { effectiveSteps: Map<Fields, Fields> },
) {
  const requirements: Requirement[] = [];
  const agents = new Map<string, string>();
  const targets = new Set<string>();
  const grants = context.grants ?? {};
  for (const prompt of selections.prompts) {
    const { id, path, step, summary } = prompt;
    const effective = effectiveStep(step, values);
    context.effectiveSteps.set(step, effective);
    const agent = String(effective.agent ?? agents.get(String(step.continue)));
    agents.set(id, agent);
    summary.agent = agent;
    if (context.allowed && !context.allowed.includes(agent)) {
      result.problems.push({
        path: `${path}.${step.agent === undefined ? "continue" : "agent"}`,
        rule: "target",
        message: `Rejected target "${agent}" for ${id}. Choose a target declared by the outer workflow: ${context.allowed.join(", ") || "(none)"}.`,
      });
      continue;
    }
    targets.add(agent);
    requirements.push({
      agent,
      path,
      mode: promptMode(grants, summary.readOnly),
    });
    checkSelectors(result, prompt, effective);
  }
  result.targets.push(...targets);
  requirements.push(
    ...generatedRequirements(selections, context.allowed ?? targets, grants),
  );
  return requirements;
}

// A generated definition can contain read-only prompts and nested workflows.
function generatedRequirements(
  selections: Selections,
  targets: Iterable<string>,
  grants: Grants,
) {
  const requirements: Requirement[] = [];
  for (const { path, step } of selections.dynamic) {
    const inherited = childGrants(grants, step);
    for (const agent of targets) {
      requirements.push({ agent, path, mode: promptMode(inherited, true) });
      if (inherited.edits || inherited.callerPermissions)
        requirements.push({ agent, path, mode: inherited });
    }
  }
  return requirements;
}

type Eligibility = Awaited<ReturnType<typeof launcherEligibility>>;

async function resolveEligibility(agent: string, context: Context) {
  try {
    return await launcherEligibility(
      agent,
      context.cwd,
      !!context.futureCheckout,
    );
  } catch (error) {
    return {
      error: errorMessage(error),
      source: error instanceof UnavailableLauncher ? error.source : undefined,
      code: error instanceof DispatchError ? error.failure.code : "target",
    };
  }
}

async function checkModes(
  requirements: Requirement[],
  result: Report,
  context: Context,
  modes: WorkflowModes,
) {
  const cache = new Map<
    string,
    Awaited<ReturnType<typeof resolveEligibility>>
  >();
  for (const { agent, path, mode } of requirements) {
    if (context.checked) {
      context.checked.get(agent, mode, path);
      continue;
    }
    let info = cache.get(agent);
    if (!info) {
      info = await resolveEligibility(agent, context);
      cache.set(agent, info);
    }
    if ("error" in info) {
      result.problems.push({
        path: `${path}.agent`,
        rule: info.code,
        message: modeProblem(
          path,
          agent,
          { ...mode, source: info.source ?? "unresolved" },
          info.error,
        ),
      });
    } else checkMapping(info, { agent, path, mode }, result, modes);
  }
}

function checkMapping(
  info: Eligibility,
  { agent, path, mode }: Requirement,
  result: Report,
  modes: WorkflowModes,
) {
  if ("deferred" in info) {
    result.warnings.push(
      `${path} (${agent}, edits-${mode.edits ? "on" : "off"}, launcher provenance: ${info.deferred}): unverified mode until the worktree-relative executable is resolved in the run checkout.`,
    );
    return;
  }
  if (supportsMode(info.binding, mode)) modes.add(info.binding, mode);
  else
    result.problems.push({
      path: `${path}.readOnly`,
      rule: "readonly-mode-unavailable",
      message: modeProblem(
        path,
        agent,
        { ...mode, source: info.binding.launcher.source },
        "no trusted safe off mapping",
      ),
    });
}

// Installed launchers carry no authoritative model or effort catalogue.
function checkSelectors(
  result: Report,
  { path, step, summary: { agent } }: Prompt,
  effective: Fields,
) {
  const pending = [];
  for (const key of ["model", "effort"]) {
    const value = effective[key];
    if (typeof value !== "string") continue;
    if (!value.trim() || value.includes("\0")) {
      const setting = fields(step[key]).$setting;
      result.problems.push({
        path: `${path}.${key}`,
        rule: "selection",
        message: `${path}.${key}${setting ? ` (setting ${setting})` : ""} for ${agent}: invalid ID ${JSON.stringify(value)}. Use a nonempty ID without NUL characters.`,
      });
    } else pending.push(key);
  }
  if (pending.length)
    result.warnings.push(
      `${path} (${agent}): unverified selection. ${pending.join(" and ")} require live adapter confirmation.`,
    );
}
