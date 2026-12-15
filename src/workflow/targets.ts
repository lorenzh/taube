// Resolve installed launchers only after the structural walk has succeeded.
import { mappedAdapter } from "../adapter-mode.ts";
import { DispatchError } from "../dispatch-error.ts";
import { installedAdapter, installedTarget } from "../installed-target.ts";
import { errorMessage } from "../shared/errors.ts";
import { type Fields, fields, type Problem } from "../workflow-format.ts";
import { effectiveStep, type Prompt, type Selections } from "./selections.ts";

async function targetEligibility(id: string, cwd: string) {
  try {
    const t = await installedTarget(id, cwd);
    const adapter = await installedAdapter(t, cwd);
    return {
      mapped: mappedAdapter(t.registryId, adapter.launcher.source),
      code: "",
      error: "",
    };
  } catch (e) {
    const code = e instanceof DispatchError ? e.failure.code : "target";
    return {
      mapped: undefined,
      code,
      error:
        e instanceof DispatchError && code === "target_unknown"
          ? `${e.message} Choose an installed target.`
          : errorMessage(e),
    };
  }
}

type Report = {
  targets: string[];
  problems: Problem[];
  warnings: string[];
};
type Context = { cwd: string; allowed?: string[]; live?: { edits: boolean } };
export async function resolveTargets(
  selections: Selections,
  values: Record<string, string>,
  result: Report,
  context: Context,
) {
  const steps = new Map<Fields, Fields>();
  if (result.problems.length) return steps;
  // A dynamic child can request read-only access on any effective outer
  // target, even when the parent grants edits.
  const requireOff =
    context.live && (!context.live.edits || selections.dynamic);
  const agents = new Map<string, string>();
  const cache = new Map<
    string,
    Awaited<ReturnType<typeof targetEligibility>>
  >();
  for (const prompt of selections.prompts) {
    const { id, path, step, summary } = prompt;
    const effective = effectiveStep(step, values);
    steps.set(step, effective);
    const agent = String(effective.agent ?? agents.get(String(step.continue)));
    agents.set(id, agent);
    summary.agent = agent;
    const field = step.agent === undefined ? "continue" : "agent";
    const p = `${path}.${field}`;
    if (context.allowed && !context.allowed.includes(agent)) {
      result.problems.push({
        path: p,
        rule: "target",
        message: `Rejected target "${agent}" for ${id}. Choose a target declared by the outer workflow: ${context.allowed.join(", ") || "(none)"}.`,
      });
      continue;
    }
    let info = cache.get(agent);
    if (!info) {
      info = await targetEligibility(agent, context.cwd);
      cache.set(agent, info);
      result.targets.push(agent);
    }
    checkTarget(result, info, prompt, requireOff);
    checkSelectors(result, prompt, effective);
  }
  return steps;
}

function checkTarget(
  result: Report,
  info: Awaited<ReturnType<typeof targetEligibility>>,
  { step, path, summary }: Prompt,
  requireOff = false,
) {
  const agent = summary.agent;
  const key = fields(step.agent).$setting;
  const setting = key ? ` (setting ${key})` : "";
  if (info.error) {
    const p = `${path}.${step.agent === undefined ? "continue" : "agent"}`;
    result.problems.push({
      path: p,
      rule: info.code,
      message: `${p}${setting}: ${agent}. ${info.error}`,
    });
  } else if ((requireOff || summary.readOnly) && !info.mapped)
    result.problems.push({
      path: `${path}.readOnly`,
      rule: "readonly-mode-unavailable",
      message: `${path}.readOnly${setting}: ${agent} has no safe off mapping. Choose an installed adapter with an explicit safe off mapping.`,
    });
}
// Installed launchers carry no authoritative model or effort catalogue.
// A fresh ACP session confirms the actual combination before prompting.
function checkSelectors(
  result: Report,
  { path, step, summary: { agent } }: Prompt,
  effective: Fields,
) {
  const pending = [];
  for (const key of ["model", "effort"]) {
    const value = effective[key];
    if (typeof value !== "string") continue;
    // The child dispatch receives each ID as a single process argument.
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
