import { randomUUID } from "node:crypto";
import {
  dispatchTurn,
  TerminalFailure,
  type WorkflowTurn,
} from "./workflow-dispatch.ts";
import { WorkflowEvaluator } from "./workflow-evaluator.ts";
import { lines } from "./workflow-expression.ts";
import { type Fields, fields } from "./workflow-format.ts";
import { workflowEntries } from "./workflow-json.ts";
import { RunLifecycle, WorkflowLimit } from "./workflow-lifecycle.ts";
import { checkedValue, lastReplyValue, stubValue } from "./workflow-schema.ts";
import { templateParts } from "./workflow-template.ts";
import type { WorkflowTrees } from "./workflow-trees.ts";
import type { validateWorkflow } from "./workflow-validate.ts";
import {
  asJson,
  type Boundary,
  type Json,
  serialized,
  spreadBytes,
  ValueSizeError,
  valueBytes,
} from "./workflow-value.ts";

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
  file?: string;
  worktree?: boolean;
  trees?: WorkflowTrees;
  caller?: WorkflowTurn["caller"];
  stub?: Fields;
  dispatch?: typeof dispatchTurn;
  runId?: string;
  event?: (type: string, path: string | null, data: Fields) => void;
  onReady?: (stop: () => void) => void;
};
function checkPrompt(prompt: string) {
  if (Buffer.byteLength(prompt) > 256 * 1024)
    throw Error("Rendered prompt exceeds 256 KiB.");
}
function checkReply(reply: string) {
  if (Buffer.byteLength(reply) > valueBytes)
    throw Error("Reply exceeds 1 MiB.");
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

class Run {
  id: string;
  totals = { dispatches: 0, retries: 0, schemaRetries: 0 };
  executions = 0;
  nextRequest = 0;
  lifecycle: RunLifecycle;
  depth: number;
  conversations = new Map<string, Conversation>();
  worker: WorkflowEvaluator;
  program: Program;
  options: Options;
  constructor(program: Program, options: Options) {
    this.id = options.runId ?? `wf-${randomUUID()}`;
    this.program = program;
    this.options = options;
    this.depth = Number(process.env.TAUBE_WORKFLOW_DEPTH ?? 0) + 1;
    this.lifecycle = new RunLifecycle(program.result.limits.runTimeout);
    options.onReady?.(() => this.lifecycle.requestStop());
    this.worker = new WorkflowEvaluator(
      program.expressions,
      fields(program.raw.define),
      this.lifecycle.controller.signal,
    );
  }
  event(type: string, path: string | null, data: Fields) {
    try {
      this.options.event?.(type, path, data);
    } catch (e) {
      this.lifecycle.stop(e instanceof Error ? e : Error(String(e)));
      throw e;
    }
  }
  async measured(path: string, work: () => Promise<Json | undefined>) {
    const start = Date.now();
    this.event("step_started", path, {});
    try {
      const value = await work();
      this.event("step_finished", path, {
        status: value === undefined ? "skipped" : "completed",
        ms: Date.now() - start,
        value,
      });
      return value;
    } catch (error) {
      if (error instanceof WorkflowLimit) this.lifecycle.stop(error);
      this.event("step_finished", path, {
        status: "failed",
        error: message(error),
        ms: Date.now() - start,
      });
      throw error;
    }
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
        this.lifecycle.check(at);
        await this.measured(at, async () => {
          if (
            step.when !== undefined &&
            !(await this.evaluate(step.when, "when", scope))
          ) {
            scope.skipped.add(id);
            return undefined;
          }
          this.execution(at);
          const value = await this.step(id, step, scope, at);
          if (step.spread === undefined) serialized(value, valueBytes);
          values[id] = value;
          scope.values[id] = value;
          return value;
        });
      } catch (error) {
        if (error instanceof ValueSizeError && error.limit === spreadBytes)
          this.lifecycle.limit("spreadBytes", at);
        this.lifecycle.check(at);
        throw Error(`${at}: ${message(error)}`);
      }
    }
    return values;
  }
  execution(path: string) {
    this.lifecycle.check(path);
    if (++this.executions > 10000) this.lifecycle.limit("maxExecutions", path);
  }
  async step(id: string, s: Fields, scope: Scope, path: string): Promise<Json> {
    if (s.repeat) return this.loop(s, scope, path);
    if (s.transform !== undefined)
      return this.evaluate(s.transform, "transform", scope);
    if (s.spread !== undefined) return this.spread(id, s, scope, path);
    return this.agent(id, s, scope, path);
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
      this.event("round_started", path, { round: count, max: repeat.max });
      last = await this.level(fields(s.steps), inner, `${path}#${count}`);
      done =
        repeat.until !== undefined &&
        !!(await this.evaluate(repeat.until, "until", inner));
      this.event("round_finished", path, { round: count, until: done });
      this.event("state_changed", path, { round: count, done, last });
    }
    return { count, done, last };
  }
  async spread(id: string, s: Fields, scope: Scope, path: string) {
    const items = (await this.evaluate(s.spread, "spread", scope)) as Json[];
    if (items.length > this.program.result.limits.maxSpread)
      this.lifecycle.limit("maxSpread", path);
    this.event("spread_started", path, { total: items.length });
    const trees = this.options.trees;
    if (s.worktree === true) {
      if (!trees) throw Error("Isolated spread requires --worktree.");
      const base = await trees.snapshot(path, id);
      for (const index of items.keys())
        await trees.plan(`${path}[${index}]`, base);
    }
    let bytes = Buffer.byteLength('{"ok":[],"errors":[]}');
    const account = (row: Json, comma: boolean) => {
      bytes += Buffer.byteLength(JSON.stringify(row)) + Number(comma);
      if (bytes > spreadBytes) this.lifecycle.limit("spreadBytes", path);
    };
    const ok: { index: number; item: Json; value: Json }[] = [];
    const errors: { index: number; item: Json; error: string }[] = [];
    let next = 0;
    const consume = async () => {
      while (next < items.length) {
        const index = next++;
        const item = items[index];
        const at = `${path}[${index}]`;
        this.execution(at);
        this.event("spread_element_started", at, { index, item });
        const worktree = trees?.value(at) ?? null;
        try {
          serialized(item, valueBytes);
          const value = (await this.measured(at, () =>
            this.agent(
              id,
              s,
              {
                ...scope,
                values: { ...scope.values, index, item },
              },
              at,
            ),
          )) as Json;
          const row = { index, item, value, worktree };
          account(row, !!ok.length);
          ok.push(row);
        } catch (error) {
          this.lifecycle.check(at);
          const row = { index, item, error: message(error), worktree };
          account(row, !!errors.length);
          errors.push(row);
        }
        this.event("spread_element_finished", at, {
          index,
          done: ok.length + errors.length,
        });
      }
    };
    const workers = await Promise.allSettled(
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
    for (const worker of workers)
      if (worker.status === "rejected") throw worker.reason;
    errors.sort((a, b) => a.index - b.index);
    ok.sort((a, b) => a.index - b.index);
    this.event("spread_joined", path, { ok, errors });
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
  async agent(
    id: string,
    s: Fields,
    scope: Scope,
    path: string,
  ): Promise<Json> {
    const prompt = await this.render(s, scope);
    const schema = s.schema === undefined ? undefined : fields(s.schema);
    const opening = schema
      ? `${prompt}\n\nReturn JSON matching this schema:\n${JSON.stringify(schema)}`
      : prompt;
    checkPrompt(opening);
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
      const value = this.stub(id, schema, this.options.stub);
      serialized(value, valueBytes);
      return value;
    }
    return this.converse(id, s, schema, opening, path, conv);
  }
  async render(s: Fields, scope: Scope) {
    const parts: string[] = [];
    let bytes = 0;
    for (const part of templateParts(lines(s.prompt) as string)) {
      const text =
        typeof part === "string"
          ? part
          : String(await this.evaluate(part.source, "placeholder", scope));
      bytes += Buffer.byteLength(text);
      if (bytes > 256 * 1024) throw Error("Rendered prompt exceeds 256 KiB.");
      parts.push(text);
    }
    const prompt = parts.join("");
    if (!prompt.trim()) throw Error("Prompt rendered to empty text.");
    return prompt;
  }
  async converse(
    id: string,
    s: Fields,
    schema: Fields | undefined,
    prompt: string,
    path: string,
    conv?: Conversation,
  ): Promise<Json> {
    for (let correction = 0; ; correction++) {
      const { turn, result } = await this.attempt(
        s,
        prompt,
        path,
        correction,
        conv,
      );
      checkReply(result.reply);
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
      if (!schema) {
        serialized(result.reply, valueBytes);
        return result.reply;
      }
      try {
        return checkedValue(schema, lastReplyValue(result.reply));
      } catch (error) {
        if (correction >= this.program.result.limits.schemaRetries) throw error;
        prompt = `Correct your final JSON value. ${message(error)}`;
      }
    }
  }
  recordAttempt(
    path: string,
    s: Fields,
    turn: WorkflowTurn,
    retry: number,
    correction: number,
    conv?: Conversation,
  ) {
    if (correction && !retry)
      this.event("schema_retry", path, {
        requestId: turn.requestId,
        correction,
      });
    if (retry) this.event("retry", path, { requestId: turn.requestId, retry });
    if (conv)
      this.event("follow_up", path, {
        requestId: turn.requestId,
        sessionId: conv.sessionId,
        acpSessionId: conv.native,
      });
    this.event("dispatch_started", path, {
      readOnly: s.readOnly === true,
      schemaType: fields(s.schema).type,
      ...turn,
      retry,
      correction,
      promptDelivered: null,
    });
  }
  async attempt(
    s: Fields,
    prompt: string,
    path: string,
    correction: number,
    conv?: Conversation,
  ) {
    checkPrompt(prompt);
    for (let retry = 0; ; retry++) {
      this.lifecycle.check(path);
      const turn = this.turn(++this.nextRequest, path, s, prompt, conv);
      if (this.options.trees) await this.options.trees.place(path, turn);
      this.admit(path, retry, correction);
      this.recordAttempt(path, s, turn, retry, correction, conv);
      this.lifecycle.check(path);
      let completed = false;
      try {
        const result = await this.dispatch(turn, s, path);
        completed = true;
        return { turn, result };
      } catch (error) {
        this.lifecycle.check(path);
        if (
          !(
            error instanceof TerminalFailure &&
            error.retryable &&
            retry < this.program.result.limits.retries
          )
        )
          throw error;
      } finally {
        if (this.options.trees)
          await this.options.trees.confirm(path, turn, completed);
      }
    }
  }
  async dispatch(turn: WorkflowTurn, s: Fields, path: string) {
    const timeout = new AbortController();
    const ms =
      Number(s.timeout ?? this.program.result.limits.stepTimeout) * 1000;
    const timer = setTimeout(
      () => timeout.abort(Error("Dispatch exceeded step timeout.")),
      ms,
    );
    const signal = AbortSignal.any([
      timeout.signal,
      this.lifecycle.controller.signal,
    ]);
    const start = Date.now();
    let recorded = false;
    const evidence = (data: Fields) => {
      recorded = true;
      this.event("dispatch_finished", path, {
        ...data,
        requestId: turn.requestId,
        ms: Date.now() - start,
      });
    };
    try {
      const result = await (this.options.dispatch ?? dispatchTurn)(
        turn,
        this.lifecycle,
        signal,
        evidence,
      );
      if (!recorded)
        evidence({ status: "completed", promptDelivered: null, ...result });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (!recorded)
        evidence({
          status: "unknown",
          promptDelivered: null,
          error: message(error),
        });
      signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  stub(id: string, schema: Fields | undefined, stubs: Fields) {
    if (!Object.hasOwn(stubs, id)) return schema ? stubValue(schema) : "stub";
    const value = asJson(stubs[id]);
    return schema ? checkedValue(schema, value) : value;
  }
  admit(path: string, retry: number, correction: number) {
    this.lifecycle.check(path);
    if (this.totals.dispatches >= this.program.result.limits.maxDispatches)
      this.lifecycle.limit("maxDispatches", path);
    if (retry) this.totals.retries++;
    else if (correction) this.totals.schemaRetries++;
    this.totals.dispatches++;
  }
  turn(
    index: number,
    step: string,
    s: Fields,
    prompt: string,
    conv?: Conversation,
  ): WorkflowTurn {
    return {
      caller: this.options.caller,
      runId: this.id,
      step,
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
  const base = { runId: run.id, totals: run.totals };
  let output: Json = null;
  try {
    if (!Number.isSafeInteger(run.depth) || run.depth < 1 || run.depth > 2)
      run.lifecycle.limit("dynamicDepth", "");
    const scope = {
      values: bindings({ inputs: asJson(program.inputs) }),
      skipped: new Set<string>(),
    };
    const values = await run.level(fields(program.raw.steps), scope, "");
    output =
      program.raw.output === undefined
        ? values
        : await run.evaluate(program.raw.output, "output", scope);
    serialized(output, valueBytes);
    run.lifecycle.check("output");
    run.event("run_output", null, { output });
  } catch (error) {
    run.lifecycle.stop(error instanceof Error ? error : Error(message(error)));
  } finally {
    try {
      try {
        await run.worker.close();
      } finally {
        await run.lifecycle.finish(run.id);
      }
    } catch (error) {
      run.lifecycle.stop(
        error instanceof Error ? error : Error(message(error)),
      );
    }
  }
  const cause = run.lifecycle.controller.signal.reason;
  if (!cause) return { ...base, status: "completed", output, error: null };
  return {
    ...base,
    status: run.lifecycle.interrupted ? "interrupted" : "failed",
    output: null,
    error: cause instanceof WorkflowLimit ? cause.toJSON() : message(cause),
  };
}
