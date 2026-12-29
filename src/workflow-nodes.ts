import type { WorkflowNode } from "./contract.ts";
import { compileExpression, lines } from "./workflow-expression.ts";
import { type Fields, fields } from "./workflow-format.ts";
import { templateParts } from "./workflow-template.ts";

function kind(step: Fields): WorkflowNode["kind"] {
  if ("spread" in step) return "spread";
  if ("repeat" in step) return "loop";
  if ("workflow" in step) return "workflow";
  return "transform" in step ? "transform" : "agent";
}

function dependencies(step: Fields, names: Set<string>) {
  const sources = [
    step.when,
    step.transform,
    step.workflow,
    step.spread,
    fields(step.repeat).until,
    fields(fields(step.repeat).state).init,
    fields(fields(step.repeat).state).next,
  ];
  for (const template of [step.prompt, step.followUpPrompt]) {
    for (const part of templateParts(lines(template) ?? ""))
      if (typeof part !== "string") sources.push(part.source);
  }
  const reads = new Set<string>();
  for (const value of sources) {
    const source = lines(value);
    if (!source) continue;
    for (const ref of compileExpression(source).refs)
      if (names.has(ref)) reads.add(ref);
  }
  return [...reads];
}
function collect(steps: Fields, names: Set<string>) {
  for (const [id, raw] of Object.entries(steps)) {
    names.add(id);
    collect(fields(fields(raw).steps), names);
  }
}
export class WorkflowNodes {
  roots: WorkflowNode[] = [];
  nodes = new Map<string, WorkflowNode>();
  names = new Set<string>();
  definitions(
    steps: Fields,
    parent: string | null = null,
    separator = ".",
  ): WorkflowNode[] {
    collect(steps, this.names);
    const added = [];
    for (const [id, raw] of Object.entries(steps)) {
      const step = fields(raw);
      const path = parent ? parent + separator + id : id;
      const repeat = fields(step.repeat);
      const node: WorkflowNode = {
        path,
        staticPath: path,
        parent,
        kind: kind(step),
        when: lines(step.when) ?? null,
        continues: typeof step.continue === "string" ? step.continue : null,
        reads: dependencies(step, this.names),
        until: lines(repeat.until) ?? null,
        max: typeof repeat.max === "number" ? repeat.max : null,
        minOk: typeof step.minOk === "number" ? step.minOk : null,
        itemCount: null,
        status: "pending",
        valueBytes: null,
        worktree: null,
        children: [],
      };
      this.add(node);
      this.definitions(fields(step.steps), path);
      added.push(node);
    }
    return added;
  }
  add(node: WorkflowNode) {
    this.nodes.set(node.path, node);
    const children = node.parent
      ? this.nodes.get(node.parent)?.children
      : this.roots;
    children?.push(node);
  }
  execution(path: string): WorkflowNode | undefined {
    const existing = this.nodes.get(path);
    if (existing) return existing;
    // Checked definitions retain the full invoking path. Strip execution
    // indices only within the workflow that owns this definition.
    const start = path.lastIndexOf("/") + 1;
    const staticPath =
      path.slice(0, start) + path.slice(start).replace(/#\d+|\[\d+\]/g, "");
    const definition = this.nodes.get(staticPath);
    if (!definition) return;
    const parent = path.replace(/(?:#\d+\.[\w]+|\[\d+\]|[./][\w]+)$/, "");
    if (parent === path || !this.execution(parent)) return;
    const node: WorkflowNode = {
      ...definition,
      path,
      parent,
      staticPath,
      kind: path.endsWith("]") ? "agent" : definition.kind,
      status: "pending",
      children: [],
      itemCount: null,
      valueBytes: null,
      worktree: null,
    };
    this.add(node);
    return node;
  }
}
