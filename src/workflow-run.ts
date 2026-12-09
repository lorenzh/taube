import { randomUUID } from "node:crypto";
import { dispatchTurn, type WorkflowTurn } from "./workflow-dispatch.ts";
import { WorkflowEvaluator } from "./workflow-evaluator.ts";
import { lines } from "./workflow-expression.ts";
import { type Fields, fields } from "./workflow-format.ts";
import { workflowEntries } from "./workflow-json.ts";
import { checkedValue, lastReplyValue, stubValue } from "./workflow-schema.ts";
import { templateParts } from "./workflow-template.ts";
import type { validateWorkflow } from "./workflow-validate.ts";
import { asJson, type Boundary, type Json } from "./workflow-value.ts";

type Program = Awaited<ReturnType<typeof validateWorkflow>>;
type Values = Record<string, Json>;
type Scope = { values: Values; skipped: Set<string> };
function bindings(...sources: Values[]): Values {
  return Object.assign(Object.create(null), ...sources);
}
type Conversation = {
  target: string;
  native: string;
  sessionId: string;
  cwd: string;
};
type Options = {
  cwd: string;
  edits: boolean;
  stub?: Fields;
  dispatch?: typeof dispatchTurn;
};
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

class Run {
  id = `wf-${randomUUID()}`;
  totals = { dispatches: 0, schemaRetries: 0 };
  depth: number;
  conversations = new Map<string, Conversation>();
  worker: WorkflowEvaluator;
  program: Program;
  options: Options;
  constructor(program: Program, options: Options) {
    this.program = program;
    this.options = options;
    this.depth = Number(process.env.TAUBE_WORKFLOW_DEPTH ?? 0) + 1;
    this.worker = new WorkflowEvaluator(
      program.expressions,
      fields(program.raw.define),
      new AbortController().signal,
    );
  }
  evaluate(value: unknown, boundary: Boundary, scope: Scope) {
    return this.worker.evaluate(
      lines(value) as string,
      boundary,
      scope.values,
      scope.skipped,
    );
  }
  async level(steps: Fields, scope: Scope, path: string): Promise<Values> {
    const values: Values = Object.create(null);
    for (const [id, raw] of workflowEntries(steps)) {
      const step = fields(raw);
      const at = path ? `${path}.${id}` : id;
      try {
        if (
          step.when !== undefined &&
          !(await this.evaluate(step.when, "when", scope))
        ) {
          scope.skipped.add(id);
          continue;
        }
        const value = await this.step(id, step, scope, at);
        values[id] = value;
        scope.values[id] = value;
      } catch (error) {
        throw Error(`${at}: ${message(error)}`);
      }
    }
    return values;
  }
  async step(id: string, s: Fields, scope: Scope, path: string): Promise<Json> {
    if (s.repeat) return this.loop(s, scope, path);
    if (s.transform !== undefined)
      return this.evaluate(s.transform, "transform", scope);
    if (s.worktree !== undefined)
      throw Error("Workflow worktrees are unavailable.");
    if (s.spread !== undefined) return this.spread(id, s, scope);
    return this.agent(id, s, scope);
  }
  async loop(s: Fields, scope: Scope, path: string) {
    const repeat = fields(s.repeat);
    let last: Values = {};
    let count = 0;
    let done = false;
    while (count < Number(repeat.max) && !done) {
      const inner = {
        values: bindings(scope.values, { round: ++count }),
        skipped: new Set(scope.skipped),
      };
      last = await this.level(fields(s.steps), inner, `${path}#${count}`);
      done =
        repeat.until !== undefined &&
        !!(await this.evaluate(repeat.until, "until", inner));
    }
    return { count, done, last };
  }
  async spread(id: string, s: Fields, scope: Scope) {
    const items = (await this.evaluate(s.spread, "spread", scope)) as Json[];
    const ok: { index: number; item: Json; value: Json }[] = [];
    const errors: { index: number; item: Json; error: string }[] = [];
    let next = 0;
    const consume = async () => {
      while (next < items.length) {
        const index = next++;
        const item = items[index];
        try {
          const value = await this.agent(id, s, {
            ...scope,
            values: { ...scope.values, index, item },
          });
          ok.push({ index, item, value });
        } catch (error) {
          errors.push({ index, item, error: message(error) });
        }
      }
    };
    await Promise.all(
      Array.from(
        {
          length: Math.min(
            items.length,
            this.program.result.limits.concurrency,
          ),
        },
        consume,
      ),
    );
    errors.sort((a, b) => a.index - b.index);
    ok.sort((a, b) => a.index - b.index);
    const min = Number(s.minOk ?? items.length);
    if (!items.length && min > 0)
      throw Error(`Empty spread cannot satisfy minOk ${min}.`);
    if (ok.length < min)
      throw Error(
        `Spread of ${items.length} elements had ${ok.length} successes; requires ${min}. ${errors[0]?.error ?? ""}`,
      );
    return { ok, errors };
  }
  conversation(id: string, s: Fields) {
    if (typeof s.continue !== "string") return;
    const conv = this.conversations.get(s.continue);
    if (!conv && id !== s.continue)
      throw Error(`Step ${s.continue} has no conversation.`);
    return conv;
  }
  async agent(id: string, s: Fields, scope: Scope): Promise<Json> {
    const prompt = await this.render(s, scope);
    const schema = s.schema === undefined ? undefined : fields(s.schema);
    const conv = this.conversation(id, s);
    if (this.options.stub) {
      if (s.spread === undefined)
        this.conversations.set(
          id,
          conv ?? {
            target: String(s.agent),
            native: id,
            sessionId: id,
            cwd: this.options.cwd,
          },
        );
      return this.stub(id, schema, this.options.stub);
    }
    return this.converse(id, s, schema, prompt, conv);
  }
  async render(s: Fields, scope: Scope) {
    const parts = [];
    for (const part of templateParts(lines(s.prompt) as string))
      parts.push(
        typeof part === "string"
          ? part
          : await this.evaluate(part.source, "placeholder", scope),
      );
    const prompt = parts.join("");
    if (!prompt.trim()) throw Error("Prompt rendered to empty text.");
    return prompt;
  }
  async converse(
    id: string,
    s: Fields,
    schema: Fields | undefined,
    prompt: string,
    conv?: Conversation,
  ): Promise<Json> {
    if (schema)
      prompt += `\n\nReturn JSON matching this schema:\n${JSON.stringify(schema)}`;
    for (let correction = 0; ; correction++) {
      const turn = this.turn(s, prompt, conv);
      const result = await (this.options.dispatch ?? dispatchTurn)(turn);
      if (conv && conv.native !== result.native)
        throw Error("Follow-up changed native conversation.");
      conv ??= {
        target: turn.target,
        native: result.native,
        sessionId: result.sessionId,
        cwd: turn.cwd,
      };
      conv.sessionId = result.sessionId;
      if (s.spread === undefined) this.conversations.set(id, conv);
      if (!schema) return result.reply;
      try {
        return checkedValue(schema, lastReplyValue(result.reply));
      } catch (error) {
        if (correction >= this.program.result.limits.schemaRetries) throw error;
        this.totals.schemaRetries++;
        prompt = `Correct your final JSON value. ${message(error)}`;
      }
    }
  }
  stub(id: string, schema: Fields | undefined, stubs: Fields) {
    if (!Object.hasOwn(stubs, id)) return schema ? stubValue(schema) : "stub";
    const value = asJson(stubs[id]);
    return schema ? checkedValue(schema, value) : value;
  }
  turn(s: Fields, prompt: string, conv?: Conversation): WorkflowTurn {
    const index = ++this.totals.dispatches;
    return {
      runId: this.id,
      requestId: `d${String(index).padStart(4, "0")}`,
      depth: this.depth,
      cwd: conv?.cwd ?? this.options.cwd,
      sessionId: conv?.sessionId,
      target: conv?.target ?? String(s.agent),
      model: s.model as string | undefined,
      effort: s.effort as string | undefined,
      prompt,
      edits: this.options.edits && s.readOnly !== true,
    };
  }
}
export async function runWorkflow(program: Program, options: Options) {
  const run = new Run(program, options);
  const scope: Scope = {
    values: bindings({ inputs: asJson(program.inputs) }),
    skipped: new Set(),
  };
  const base = { runId: run.id, totals: run.totals };
  try {
    if (!Number.isSafeInteger(run.depth) || run.depth < 1 || run.depth > 2)
      throw Error("Workflow nesting depth exceeded.");
    const values = await run.level(fields(program.raw.steps), scope, "");
    const output =
      program.raw.output === undefined
        ? values
        : await run.evaluate(program.raw.output, "output", scope);
    return { ...base, status: "completed", output, error: null };
  } catch (error) {
    return { ...base, status: "failed", output: null, error: message(error) };
  } finally {
    await run.worker.close();
  }
}
