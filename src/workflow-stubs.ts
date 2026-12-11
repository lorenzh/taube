import { isRecord } from "./shared/record.ts";
import { type Fields, fields } from "./workflow-format.ts";

const idPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
// One workflow scope: enclosing loop rounds, then a step or spread element.
const segmentPattern =
  /^(?:[A-Za-z_][A-Za-z0-9_]*#[1-9]\d*\.)*[A-Za-z_][A-Za-z0-9_]*(?:\[(?:0|[1-9]\d*)\])?$/;

function checkPathSyntax(key: string, limits: Record<string, number>) {
  const segments = key.split("/");
  if (segments.length > 3 || !segments.every((s) => segmentPattern.test(s)))
    unknown(key);
  if (segments.slice(0, -1).some((s) => s.endsWith("]"))) unknown(key);
  const rounds = [...key.matchAll(/#(\d+)/g)];
  if (
    rounds.length > 3 ||
    rounds.some((round) => Number(round[1]) > limits.maxRounds)
  )
    unknown(key);
  const index = key.match(/\[(\d+)\]$/);
  if (index && Number(index[1]) >= limits.maxSpread) unknown(key);
}

function maps(raw: Fields) {
  if (!Object.hasOwn(raw, "$stubVersion")) return { byStep: raw, byPath: {} };
  if (raw.$stubVersion !== 1) throw Error("Unsupported $stubVersion. Use 1.");
  if (
    !isRecord(raw.byStep) ||
    !isRecord(raw.byPath) ||
    Object.keys(raw).some(
      (key) => !["$stubVersion", "byStep", "byPath"].includes(key),
    )
  )
    throw Error(
      "Supply a version 1 stub envelope with byStep and byPath objects.",
    );
  return { byStep: raw.byStep, byPath: raw.byPath };
}

function unknown(key: string): never {
  throw Error(`Unknown stub step or execution path: ${key}.`);
}

function stepAt(steps: Fields, id: string, key: string) {
  if (!Object.hasOwn(steps, id)) unknown(key);
  return fields(steps[id]);
}

function pathTarget(
  steps: Fields,
  segment: string,
  maxSpread: number,
  key: string,
  child: boolean,
) {
  const parts = segment.split(".");
  const leaf = parts.pop() as string;
  for (const part of parts) {
    const [id, round] = part.split("#");
    const step = stepAt(steps, id, key);
    if (!isRecord(step.repeat) || Number(round) > Number(step.repeat.max))
      unknown(key);
    steps = fields(step.steps);
  }
  const [id, index] = leaf.replace("]", "").split("[");
  const step = stepAt(steps, id, key);
  if (child) {
    if (step.workflow === undefined || index !== undefined) unknown(key);
    return;
  }
  if (
    step.prompt === undefined ||
    (step.spread === undefined) !== (index === undefined)
  )
    unknown(key);
  if (
    index !== undefined &&
    Number(index) >= Number(step.maxItems ?? maxSpread)
  )
    unknown(key);
}

export class WorkflowStubs {
  readonly raw: Fields;
  private byStep: Fields;
  private byPath: Fields;
  private missing: Set<string>;
  private pending = new Map<string, string[]>();
  private maxSpread: number;

  constructor(raw: Fields, steps: Fields, limits: Record<string, number>) {
    this.raw = raw;
    const { byStep, byPath } = maps(raw);
    this.byStep = byStep;
    this.byPath = byPath;
    this.maxSpread = limits.maxSpread;
    this.missing = new Set(Object.keys(byStep));
    for (const id of this.missing) if (!idPattern.test(id)) unknown(id);
    const paths = Object.keys(byPath);
    for (const key of paths) checkPathSyntax(key, limits);
    this.pending.set("", paths);
    this.register("", steps);
  }

  private collect(steps: Fields): boolean {
    let dynamic = false;
    for (const [id, raw] of Object.entries(steps)) {
      const step = fields(raw);
      if (step.prompt !== undefined) this.missing.delete(id);
      if (step.workflow !== undefined) dynamic = true;
      if (step.repeat && this.collect(fields(step.steps))) dynamic = true;
    }
    return dynamic;
  }

  register(parent: string, steps: Fields) {
    const dynamic = this.collect(steps);
    if (!parent && !dynamic && this.missing.size) this.finishIds();
    for (const key of this.pending.get(parent) ?? []) {
      const rest = parent ? key.slice(parent.length + 1) : key;
      const [segment] = rest.split("/");
      const child = segment.length < rest.length;
      pathTarget(steps, segment, this.maxSpread, key, child);
      if (child) {
        const next = parent ? `${parent}/${segment}` : segment;
        const list = this.pending.get(next) ?? [];
        list.push(key);
        this.pending.set(next, list);
      }
    }
    this.pending.delete(parent);
  }

  private finishIds() {
    for (const id of this.missing) unknown(id);
  }

  finish() {
    this.finishIds();
    for (const keys of this.pending.values()) unknown(keys[0]);
  }

  reply(id: string, path: string) {
    if (Object.hasOwn(this.byPath, path)) return this.byPath[path];
    if (Object.hasOwn(this.byStep, id)) return this.byStep[id];
    return undefined;
  }
}
