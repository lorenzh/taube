import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DispatchError } from "./dispatch-error.ts";
import { isRecord } from "./shared/record.ts";
import {
  childGrants,
  launcherFingerprint,
  promptMode,
  type WorkflowModes,
  WorkflowPreflightFailure,
} from "./workflow/modes.ts";
import type { PreparedConversation } from "./workflow/preparation.ts";
import { resolveTargets } from "./workflow/targets.ts";
import {
  dispatchTurn,
  TerminalFailure,
  type WorkflowAttempt,
  type WorkflowTurn,
} from "./workflow-dispatch.ts";
import { EmptyResult, WorkflowEvaluator } from "./workflow-evaluator.ts";
import { lines } from "./workflow-expression.ts";
import { type Fields, fields } from "./workflow-format.ts";
import type { WriterRecordKind } from "./workflow-journal.ts";
import { workflowEntries } from "./workflow-json.ts";
import { RunLifecycle, WorkflowLimit } from "./workflow-lifecycle.ts";
import type { Conversation, WorkflowReplay } from "./workflow-replay.ts";
import { checkedValue, lastReplyValue, stubValue } from "./workflow-schema.ts";
import { WorkflowStubs } from "./workflow-stubs.ts";
import { templateParts } from "./workflow-template.ts";
import type { WorkflowTrees } from "./workflow-trees.ts";
import {
  validateSubworkflow,
  type validateWorkflow,
} from "./workflow-validate.ts";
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
type Scope = {
  values: Values;
  skipped: Set<string>;
  conversations: Map<string, Conversation>;
  loopDepth: number;
  dynamicDepth: number;
  grants: ReturnType<typeof promptMode>;
};
function bindings(...sources: Values[]): Values {
  return Object.assign(Object.create(null), ...sources);
}
type Options = {
  callerPermissions?: boolean;
  registered?: (receipt: {
    runId: string;
    status: "running";
    journal: string;
  }) => void;
  replay?: WorkflowReplay;
  cwd: string;
  edits: boolean;
  file?: string;
  name?: string;
  worktree?: boolean;
  trees?: WorkflowTrees;
  modes?: WorkflowModes;
  caller?: WorkflowTurn["caller"];
  stub?: Fields | WorkflowStubs;
  dispatch?: (turn: WorkflowTurn) => ReturnType<typeof dispatchTurn>;
  runId?: string;
  event?: (type: WriterRecordKind, path: string | null, data: Fields) => void;
  onReady?: (stop: () => void) => void;
};
type PendingMessage = { prompt?: string; recovery?: boolean };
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

function adoptConversation(
  conversations: Map<string, Conversation>,
  recovered: Conversation,
  intended?: Conversation,
) {
  if (
    intended &&
    (intended.native !== recovered.native ||
      intended.target !== recovered.target ||
      intended.cwd !== recovered.cwd)
  )
    throw Error("Pending workflow turn changed conversation.");
  const prior = [...conversations.values()].find(
    (c) =>
      c.native === recovered.native &&
      c.cwd === recovered.cwd &&
      c.target === recovered.target,
  );
  return prior ? Object.assign(prior, recovered) : recovered;
}

class Run {
  id: string;
  totals = { dispatches: 0, retries: 0, schemaRetries: 0 };
  stubs?: WorkflowStubs;
  modes?: WorkflowModes;
  executions = 0;
  nextRequest = 0;
  lifecycle: RunLifecycle;
  depth: number;
  worker: WorkflowEvaluator;
  program: Program;
  options: Options;
  constructor(program: Program, options: Options) {
    this.id = options.runId ?? `wf-${randomUUID()}`;
    this.program = program;
    this.options = options;
    this.depth = Number(process.env.TAUBE_WORKFLOW_DEPTH ?? 0) + 1;
    const replay = options.replay;
    if (replay) {
      this.nextRequest = replay.nextRequest;
      this.executions = replay.executions;
      const { dispatches, retries, schemaRetries } = replay.manifest.totals;
      this.totals = { dispatches, retries, schemaRetries };
    }
    this.lifecycle = new RunLifecycle(
      program.result.limits.runTimeout -
        (replay?.manifest.totals.ms ?? 0) / 1000,
    );
    options.onReady?.(() => this.lifecycle.requestStop());
    this.worker = new WorkflowEvaluator(
      program.expressions,
      fields(program.raw.define),
      this.lifecycle.controller.signal,
    );
  }
  prepareStubs(steps: Fields) {
    if (this.options.stub)
      this.stubs =
        this.options.stub instanceof WorkflowStubs
          ? this.options.stub
          : new WorkflowStubs(
              this.options.stub,
              steps,
              this.program.result.limits,
            );
    if (this.stubs && this.options.replay)
      for (const [path, saved] of this.options.replay.structures)
        this.stubs.register(path, saved);
  }
  async prepareModes() {
    if (!this.stubs)
      this.modes =
        this.options.modes ??
        (await prepareWorkflowModes(this.program, this.options));
  }
  event(type: WriterRecordKind, path: string | null, data: Fields) {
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
  async level(
    steps: Fields,
    scope: Scope,
    path: string,
    separator = ".",
  ): Promise<Values> {
    const values: Values = Object.create(null);
    for (const [id, raw] of workflowEntries(steps)) {
      const step = fields(raw);
      const at = path ? `${path}${separator}${id}` : id;
      try {
        this.lifecycle.check(at);
        const saved = this.options.replay?.steps.get(at);
        if (saved?.status === "skipped") {
          scope.skipped.add(id);
          continue;
        }
        if (saved?.status === "completed") {
          values[id] = asJson(saved.value);
          scope.values[id] = values[id];
          continue;
        }
        await this.measured(at, async () => {
          if (
            !this.options.replay?.executed.has(at) &&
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
        throw Error(`${at}: ${message(error)}`, { cause: error });
      }
    }
    return values;
  }
  execution(path: string) {
    this.lifecycle.check(path);
    if (this.options.replay?.executed.has(path)) return;
    this.event("execution", path, {});
    if (++this.executions > 10000) this.lifecycle.limit("maxExecutions", path);
  }
  async step(id: string, s: Fields, scope: Scope, path: string): Promise<Json> {
    if (s.workflow !== undefined) return this.subworkflow(s, scope, path);
    if (s.repeat) return this.loop(s, scope, path);
    if (s.transform !== undefined)
      return this.evaluate(s.transform, "transform", scope);
    if (s.spread !== undefined) return this.spread(id, s, scope, path);
    return this.agent(id, s, scope, path);
  }
  async subworkflow(s: Fields, scope: Scope, path: string): Promise<Json> {
    if (scope.dynamicDepth >= 2) this.lifecycle.limit("dynamicDepth", path);
    const raw = await this.evaluate(s.workflow, "workflow", scope);
    const grants = childGrants(scope.grants, s);
    const child = await validateSubworkflow(
      raw,
      this.program,
      new Set([...Object.keys(scope.values), ...scope.skipped]),
      scope.loopDepth,
      this.options.cwd,
      {
        writes: grants.edits || grants.callerPermissions,
        grants,
        checked: this.modes,
        worktree: this.options.worktree,
      },
    );
    const inner: Scope = {
      ...scope,
      grants,
      values: bindings(scope.values),
      skipped: new Set(scope.skipped),
      conversations: this.options.replay?.namespace(`${path}/`) ?? new Map(),
      dynamicDepth: scope.dynamicDepth + 1,
    };
    return this.worker.withExpressions(child.expressions, async () => {
      const saved = this.options.replay?.structures.get(path);
      if (
        saved &&
        !isDeepStrictEqual(JSON.parse(JSON.stringify(child.steps)), saved)
      )
        throw Error("Checked workflow definition changed during replay.");
      this.stubs?.register(path, child.steps);
      if (!saved) this.event("structure_checked", path, { steps: child.steps });
      const values = await this.level(child.steps, inner, path, "/");
      return child.output === undefined
        ? values
        : this.evaluate(child.output, "output", inner);
    });
  }
  async state(
    expression: unknown,
    boundary: "state.init" | "state.next",
    scope: Scope,
    keys: string[],
  ) {
    const value = await this.evaluate(expression, boundary, scope);
    if (!isRecord(value)) throw Error(`${boundary} must produce an object.`);
    for (const key of keys)
      if (!Object.hasOwn(value, key))
        throw Error(`${boundary} is missing initial key ${key}.`);
    return value;
  }
  async loop(s: Fields, scope: Scope, path: string) {
    const repeat = fields(s.repeat);
    const carried = fields(repeat.state);
    let state =
      repeat.state === undefined
        ? scope.values.state
        : await this.state(carried.init, "state.init", scope, []);
    const keys = Object.keys(state ?? {});
    let last: Values = {};
    let count = 0;
    let done = false;
    const saved = this.options.replay?.states.get(path);
    if (saved) {
      count = Number(saved.round);
      done = saved.done === true;
      last = fields(saved.last) as Values;
      if (saved.state !== undefined) state = asJson(saved.state);
    }
    while (count < Number(repeat.max) && !done) {
      const inner = {
        ...scope,
        loopDepth: scope.loopDepth + 1,
        values: bindings(scope.values, { round: ++count }),
        skipped: new Set(scope.skipped),
      };
      if (state !== undefined) inner.values.state = state;
      this.event("round_started", path, { round: count, max: repeat.max });
      last = await this.level(fields(s.steps), inner, `${path}#${count}`);
      if (repeat.state !== undefined) {
        state = await this.state(carried.next, "state.next", inner, keys);
        inner.values.state = state;
      }
      done =
        repeat.until !== undefined &&
        !!(await this.evaluate(repeat.until, "until", inner));
      this.event("round_finished", path, { round: count, until: done });
      this.event("state_changed", path, {
        round: count,
        done,
        last,
        ...(state !== undefined && { state }),
      });
    }
    return { count, done, last, ...(state !== undefined && { state }) };
  }
  checkSpreadWidth(s: Fields, path: string, width: number) {
    if (width > Number(s.maxItems ?? this.program.result.limits.maxSpread))
      this.lifecycle.limit(
        s.maxItems === undefined ? "maxSpread" : "maxItems",
        path,
      );
  }
  async spread(id: string, s: Fields, scope: Scope, path: string) {
    const items = (await this.evaluate(s.spread, "spread", scope)) as Json[];
    this.checkSpreadWidth(s, path, items.length);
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
        const saved = this.options.replay?.steps.get(at);
        if (saved?.status === "completed") {
          const row = {
            index,
            item,
            value: asJson(saved.value),
            worktree: trees?.value(at) ?? null,
          };
          account(row, !!ok.length);
          ok.push(row);
          continue;
        }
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
  conversation(id: string, s: Fields, scope: Scope) {
    if (typeof s.continue !== "string") return;
    const conv = scope.conversations.get(s.continue);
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
    const schema = s.schema === undefined ? undefined : fields(s.schema);
    const conv = this.conversation(id, s, scope);
    if (this.stubs) {
      await this.selectPrompt(s, scope, {
        resumed: conv !== undefined,
        schemaText: schema && JSON.stringify(schema),
        correction: 0,
      });
      if (s.spread === undefined)
        scope.conversations.set(
          id,
          conv ?? {
            target: String((this.program.effectiveSteps.get(s) ?? s).agent),
            native: id,
            sessionId: id,
            cwd: this.options.cwd,
          },
        );
      const value = this.stub(schema, this.stubs.reply(id, path));
      serialized(value, valueBytes);
      return value;
    }
    const effective =
      scope.dynamicDepth &&
      !scope.grants.edits &&
      !scope.grants.callerPermissions
        ? { ...s, readOnly: true }
        : s;
    return this.converse(id, effective, schema, scope, path, conv);
  }
  async render(template: unknown, scope: Scope) {
    const parts: string[] = [];
    let bytes = 0;
    let occurrence = 0;
    for (const part of templateParts(lines(template) as string)) {
      let text: string;
      if (typeof part === "string") text = part;
      else {
        occurrence++;
        try {
          text = String(await this.evaluate(part.source, "placeholder", scope));
        } catch (error) {
          // Expression errors can include input values. Identify the location
          // without copying those values or the rendered prompt.
          const detail =
            error instanceof EmptyResult
              ? `empty result${error.skippedDetail}`
              : "evaluation failed";
          throw Error(`Placeholder ${occurrence}: ${detail}.`, {
            cause: error,
          });
        }
      }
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
    scope: Scope,
    path: string,
    conv?: Conversation,
  ): Promise<Json> {
    const { conversations } = scope;
    const pending = this.options.replay?.pending.get(path);
    if (pending) {
      if (pending.conv)
        conv = adoptConversation(conversations, pending.conv, conv);
      if (pending.reply !== undefined) {
        if (conv && s.spread === undefined) conversations.set(id, conv);
        return schema
          ? checkedValue(schema, lastReplyValue(pending.reply))
          : pending.reply;
      }
    }
    return this.promptTurns(
      id,
      s,
      schema,
      scope,
      path,
      conv,
      pending?.correction ?? 0,
      pending?.retry ?? 0,
      pending,
    );
  }
  private async promptTurns(
    id: string,
    s: Fields,
    schema: Fields | undefined,
    scope: Scope,
    path: string,
    conv: Conversation | undefined,
    first: number,
    initialRetry: number,
    pending?: PendingMessage,
  ): Promise<Json> {
    let prompt = pending?.prompt;
    const schemaText = schema && JSON.stringify(schema);
    let retry = initialRetry;
    for (let correction = first; ; correction++) {
      const prior = conv;
      const override = prompt;
      const { turn, result } = await this.attempt(
        s,
        await this.message(s, scope, {
          override,
          schemaText,
          prior,
          correction,
        }),
        path,
        correction,
        conv,
        retry,
        {
          prompt: override,
          recovery: correction === first && pending?.recovery,
        },
      );
      retry = 0;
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
      conv.schemaText = schemaText;
      if (s.spread === undefined) scope.conversations.set(id, conv);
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
  // Without a follow-up template the message cannot depend on the confirmed
  // conversation, so render it before the dispatch takes its admission.
  private async message(
    s: Fields,
    scope: Scope,
    choice: {
      override?: string;
      schemaText?: string;
      prior?: Conversation;
      correction: number;
    },
  ) {
    const render = (resumed: boolean) =>
      this.selectPrompt(s, scope, { ...choice, resumed });
    return {
      render,
      eager: s.followUpPrompt === undefined ? await render(false) : undefined,
    };
  }
  private async selectPrompt(
    s: Fields,
    scope: Scope,
    {
      resumed,
      override,
      schemaText,
      prior,
      correction,
    }: {
      resumed: boolean;
      override?: string;
      schemaText?: string;
      prior?: Conversation;
      correction: number;
    },
  ) {
    const focused = resumed && s.followUpPrompt !== undefined;
    const body =
      override ??
      (await this.render(focused ? s.followUpPrompt : s.prompt, scope));
    const includeSchema =
      schemaText &&
      ((correction === 0 && !focused) ||
        prior?.schemaText !== schemaText ||
        (correction > 0 && focused));
    const suffix = `\n\nReturn JSON matching this schema:\n${schemaText}`;
    const text =
      includeSchema && !(override !== undefined && body.endsWith(suffix))
        ? body + suffix
        : body;
    checkPrompt(text);
    return text;
  }
  recordAttempt(
    path: string,
    s: Fields,
    turn: WorkflowAttempt,
    retry: number,
    correction: number,
    conv: Conversation | undefined,
    pending: PendingMessage,
    eager: string | undefined,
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
    const { checkedMode: _, ...recordedTurn } = turn;
    this.event("dispatch_started", path, {
      readOnly: s.readOnly === true,
      schemaType: fields(s.schema).type,
      ...recordedTurn,
      ...(turn.checkedMode && {
        launcherFingerprint: launcherFingerprint(turn.checkedMode),
      }),
      retry,
      correction,
      preparedDelivery: true,
      // A focused message is chosen later, so its size is not known yet.
      promptBytes: eager === undefined ? null : Buffer.byteLength(eager),
      pendingPrompt: pending.prompt,
      recovery: pending.recovery,
      promptDelivered: null,
    });
  }
  async attempt(
    s: Fields,
    message: { eager?: string; render: (resumed: boolean) => Promise<string> },
    path: string,
    correction: number,
    conv: Conversation | undefined,
    initialRetry: number,
    pending: PendingMessage,
  ) {
    for (let retry = initialRetry; ; retry++) {
      this.lifecycle.check(path);
      const turn = this.turn(++this.nextRequest, path, s, conv);
      this.event("request_reserved", path, { requestId: turn.requestId });
      if (this.options.trees) await this.options.trees.place(path, turn);
      this.admit(path, retry, correction);
      this.recordAttempt(
        path,
        s,
        turn,
        retry,
        correction,
        conv,
        pending,
        message.eager,
      );
      this.lifecycle.check(path);
      let completed = false;
      const announce = (prompt: string) => {
        this.event("prompt_selected", path, {
          requestId: turn.requestId,
          prompt,
        });
        return prompt;
      };
      try {
        const result = await this.dispatch(
          turn,
          s,
          path,
          async ({ resumed }, signal) => {
            const prompt = await message.render(resumed);
            signal.throwIfAborted();
            return announce(prompt);
          },
          message.eager === undefined
            ? undefined
            : () => announce(String(message.eager)),
        );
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
  async dispatch(
    turn: WorkflowAttempt,
    s: Fields,
    path: string,
    select: (
      prepared: PreparedConversation,
      signal: AbortSignal,
    ) => Promise<string>,
    // A message that cannot depend on the conversation is already rendered, so
    // the admitted dispatch starts without another await before it.
    immediate?: () => string,
  ) {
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
      const pending = (requestId: string, sessionId?: string) => {
        if (sessionId)
          this.event("question_pending", path, {
            questionId: requestId,
            sessionId,
          });
        else this.event("permission_pending", path, { requestId });
      };
      const result = this.options.dispatch
        ? await this.options.dispatch({
            ...turn,
            prompt:
              immediate?.() ??
              (await select(
                {
                  requestId: turn.requestId,
                  sessionId: turn.sessionId ?? turn.requestId,
                  native: turn.checkedMode?.native ?? turn.requestId,
                  resumed: turn.sessionId !== undefined,
                },
                signal,
              )),
          })
        : await dispatchTurn(
            turn,
            this.lifecycle,
            signal,
            evidence,
            pending,
            select,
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
      if (error instanceof TerminalFailure) throw error.atStep(turn, s);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  stub(schema: Fields | undefined, reply: unknown) {
    if (reply === undefined) return schema ? stubValue(schema) : "stub";
    const value = asJson(reply);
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
    conv?: Conversation,
  ): WorkflowAttempt {
    const selection = this.program.effectiveSteps.get(s) ?? s;
    const target = conv?.target ?? String(selection.agent);
    const mode = promptMode(this.options, s.readOnly === true);
    const checkedMode = this.modes?.get(target, mode, step);
    return {
      checkedMode: checkedMode && { ...checkedMode, native: conv?.native },
      caller: this.options.caller,
      runId: this.id,
      step,
      requestId: `d${String(index).padStart(4, "0")}`,
      depth: this.depth,
      cwd: conv?.cwd ?? this.options.cwd,
      sessionId: conv?.sessionId,
      target,
      model: selection.model as string | undefined,
      effort: selection.effort as string | undefined,
      ...mode,
    };
  }
}
export async function prepareWorkflowModes(program: Program, options: Options) {
  const { selections, resolvedSettings } = program;
  const result = {
    targets: [],
    problems: [] as Program["result"]["problems"],
    warnings: [],
  };
  const { modes } = await resolveTargets(selections, resolvedSettings, result, {
    cwd: options.cwd,
    grants: options,
  });
  const [problem, ...remaining] = result.problems;
  if (problem) throw new WorkflowPreflightFailure([problem, ...remaining]);
  await options.replay?.verifyLauncherModes(modes, fields(program.raw.steps));
  return modes;
}

export async function runWorkflow(program: Program, options: Options) {
  const run = new Run(program, options);
  const base = { runId: run.id, totals: run.totals };
  let output: Json = null;
  try {
    if (!Number.isSafeInteger(run.depth) || run.depth < 1 || run.depth > 2)
      run.lifecycle.limit("dynamicDepth", "");
    const scope = {
      grants: promptMode(options, false),
      loopDepth: 0,
      dynamicDepth: 0,
      conversations:
        options.replay?.namespace("") ?? new Map<string, Conversation>(),
      values: bindings({ inputs: asJson(program.inputs) }),
      skipped: new Set<string>(),
    };
    const steps = fields(program.raw.steps);
    run.prepareStubs(steps);
    await run.prepareModes();
    const values = await run.level(steps, scope, "");
    run.stubs?.finish();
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
    ...workflowFailure(cause),
  };
}

function workflowFailure(cause: unknown): {
  failure?: { code: string };
  problems?: Program["result"]["problems"];
} {
  if (cause instanceof WorkflowPreflightFailure)
    return { failure: cause.failure, problems: cause.problems };
  if (cause instanceof DispatchError) return { failure: cause.failure };
  if (cause instanceof TerminalFailure && typeof cause.code === "string")
    return { failure: { code: cause.code } };
  if (cause instanceof Error && cause.cause)
    return workflowFailure(cause.cause);
  return {};
}
