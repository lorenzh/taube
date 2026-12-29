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

type Agent = { agent: string; setting?: string };
type Requirement = Agent & {
  path: string;
  field: "agent" | "continue" | "workflow";
  mode: Mode;
  explicitReadOnly?: boolean;
};

function agentSelection(
  step: Fields,
  effective: Fields,
  agents: Map<string, Agent>,
): Agent {
  const prior = agents.get(String(step.continue));
  if (effective.agent === undefined && prior) return prior;
  const setting = fields(step.agent).$setting;
  return {
    agent: String(effective.agent),
    setting: typeof setting === "string" ? setting : undefined,
  };
}

function diagnosticStep({ path, setting }: Requirement) {
  return setting ? `${path} (setting ${setting})` : path;
}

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
  const agents = new Map<string, Agent>();
  const targets = new Map<string, Agent>();
  const grants = context.grants ?? {};
  for (const prompt of selections.prompts) {
    const { id, path, step, summary } = prompt;
    const effective = effectiveStep(step, values);
    context.effectiveSteps.set(step, effective);
    const selected = agentSelection(step, effective, agents);
    const { agent } = selected;
    agents.set(id, selected);
    summary.agent = agent;
    if (context.allowed && !context.allowed.includes(agent)) {
      result.problems.push({
        path: `${path}.${step.agent === undefined ? "continue" : "agent"}`,
        rule: "target",
        message: `Rejected target "${agent}" for ${id}. Choose a target declared by the outer workflow: ${context.allowed.join(", ") || "(none)"}.`,
      });
      continue;
    }
    if (!targets.has(agent)) targets.set(agent, selected);
    requirements.push({
      ...selected,
      path,
      field: step.agent === undefined ? "continue" : "agent",
      explicitReadOnly: step.readOnly === true,
      mode: promptMode(grants, summary.readOnly),
    });
    checkSelectors(result, prompt, effective);
  }
  result.targets.push(...targets.keys());
  requirements.push(
    ...generatedRequirements(
      selections,
      context.allowed?.map((agent) => ({ agent })) ?? targets.values(),
      grants,
    ),
  );
  return requirements;
}

// A generated definition can contain read-only prompts and nested workflows.
function generatedRequirements(
  selections: Selections,
  targets: Iterable<Agent>,
  grants: Grants,
) {
  const requirements: Requirement[] = [];
  for (const { path, step } of selections.dynamic) {
    const inherited = childGrants(grants, step);
    for (const target of targets) {
      const requirement = { ...target, path, field: "workflow" as const };
      requirements.push({ ...requirement, mode: promptMode(inherited, true) });
      if (inherited.edits || inherited.callerPermissions)
        requirements.push({ ...requirement, mode: inherited });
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
  for (const requirement of requirements) {
    const { agent, path, field, mode } = requirement;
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
        path: `${path}.${field}`,
        rule: info.code,
        message: modeProblem(
          diagnosticStep(requirement),
          agent,
          { ...mode, source: info.source ?? "unresolved" },
          info.error,
        ),
      });
    } else checkMapping(info, requirement, result, modes);
  }
}

function checkMapping(
  info: Eligibility,
  requirement: Requirement,
  result: Report,
  modes: WorkflowModes,
) {
  const { agent, path, field, mode, explicitReadOnly } = requirement;
  if ("deferred" in info) {
    result.warnings.push(
      `${diagnosticStep(requirement)} (${agent}, edits-${mode.edits ? "on" : "off"}, launcher provenance: ${info.deferred}): unverified mode until the worktree-relative executable is resolved in the run checkout.`,
    );
    return;
  }
  if (supportsMode(info.binding, mode)) modes.add(info.binding, mode);
  else
    result.problems.push({
      path: `${path}.${explicitReadOnly ? "readOnly" : field}`,
      rule: "readonly-mode-unavailable",
      message: modeProblem(
        diagnosticStep(requirement),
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
