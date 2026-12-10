import { on } from "node:events";
import { Worker } from "node:worker_threads";
import { type compileExpression, lines } from "./workflow-expression.ts";
import { workflowEntries } from "./workflow-json.ts";
import { type Boundary, type Json, ValueSizeError } from "./workflow-value.ts";
import type { Init, Reply, Request } from "./workflow-worker.ts";

type Expressions = ReadonlyMap<string, ReturnType<typeof compileExpression>>;
type Job = {
  expressions: Expressions;
  request: Request;
  resolve: (value: Json) => void;
  reject: (error: unknown) => void;
};
const handshakeMs = 3000;

// Constructed from the validated request, never from expression error text.
export class EmptyResult extends Error {
  readonly skippedDetail: string;
  constructor(request: Request) {
    const names = request.skipped.join(", ");
    const skipped = names ? `; skipped: ${names}` : "";
    super(`Empty ${request.boundary} result${skipped}.`.slice(0, 2048));
    this.skippedDetail = skipped.slice(0, 2000);
  }
}

class Generation {
  worker: Worker;
  messages: AsyncIterator<unknown[]>;
  ready = false;
  registration?: number;
  constructor(init: Init) {
    const file = import.meta.url.endsWith(".ts")
      ? "./workflow-worker.ts"
      : "./workflow-worker.js";
    this.worker = new Worker(new URL(file, import.meta.url), {
      workerData: init,
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    this.messages = on(this.worker, "message", { close: ["exit"] });
  }
  async receive(ms: number, timeout: string): Promise<Reply> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.messages.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error(timeout)), ms);
        }),
      ]);
      if (result.done) throw Error("Expression worker exited.");
      return result.value[0] as Reply;
    } finally {
      clearTimeout(timer);
    }
  }
  async begin(request: Request, expressions: Expressions) {
    if (!this.ready) {
      const reply = await this.receive(
        handshakeMs,
        "Expression worker startup timed out.",
      );
      if (reply.kind !== "ready") throw Error("Expected worker readiness.");
      this.ready = true;
    }
    // Send the checked identities once per scope in each worker generation.
    if (
      request.registration !== undefined &&
      request.registration !== this.registration
    ) {
      this.worker.postMessage({ ...request, sources: [...expressions.keys()] });
      this.registration = request.registration;
    } else this.worker.postMessage(request);
    const reply = await this.receive(
      handshakeMs,
      "Expression worker handshake timed out.",
    );
    if (reply.kind !== "started") throw Error("Expected evaluation start.");
  }
  async stop() {
    await this.worker.terminate();
    await this.messages.return?.();
  }
}

// Construct once per validated run, with its ordered define object. The caller
// owns run state; each queued job keeps only its referenced bindings.
export class WorkflowEvaluator {
  private expressions: Expressions;
  private registration?: number;
  private nextRegistration = 0;
  private init: Init;
  private signal: AbortSignal;
  private jobs: Job[] = [];
  private generation?: Generation;
  private draining = false;
  private stopped?: Error;
  private termination?: Promise<void>;
  constructor(
    expressions: Expressions,
    defines: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    this.expressions = expressions;
    this.init = {
      sources: [...expressions.keys()],
      defines: workflowEntries(defines).map(([name, value]) => {
        const source = lines(value);
        if (!source || !expressions.get(source)?.literal)
          throw Error(`Invalid define ${name}.`);
        return [name, source];
      }),
    };
    this.signal = signal;
    signal.addEventListener("abort", this.abort, { once: true });
    if (signal.aborted) this.abort();
  }
  async withExpressions<T>(
    expressions: Expressions,
    execute: () => Promise<T>,
  ) {
    const previous = this.expressions;
    const registration = this.registration;
    this.expressions = expressions;
    this.registration = ++this.nextRegistration;
    try {
      return await execute();
    } finally {
      this.expressions = previous;
      this.registration = registration;
    }
  }
  evaluate(
    source: string,
    boundary: Boundary,
    values: Readonly<Record<string, Json>>,
    skipped: ReadonlySet<string> = new Set(),
  ): Promise<Json> {
    if (this.stopped) return Promise.reject(this.stopped);
    const expression = this.expressions.get(source);
    if (!expression)
      return Promise.reject(Error("Use a validated expression."));
    const bindings: Record<string, Json> = Object.create(null);
    const absent: string[] = [];
    for (const name of expression.refs) {
      if (skipped.has(name)) absent.push(name);
      else if (Object.hasOwn(values, name)) bindings[name] = values[name];
    }
    return new Promise((resolve, reject) => {
      this.jobs.push({
        expressions: this.expressions,
        request: {
          source,
          boundary,
          bindings,
          skipped: absent,
          registration: this.registration,
        },
        resolve,
        reject,
      });
      if (!this.draining) void this.drain();
    });
  }
  private async drain() {
    this.draining = true;
    let deaths = 0;
    while (this.jobs.length) {
      const job = this.jobs[0];
      let started = false;
      try {
        this.generation ??= new Generation(this.init);
        await this.generation.begin(job.request, job.expressions);
        started = true;
        deaths = 0;
        const reply = await this.generation.receive(
          1000,
          "Expression exceeded 1 second.",
        );
        this.finish(job, reply);
      } catch (error) {
        if (started) job.reject(error);
        await this.retire();
        if (!started && ++deaths >= 3)
          await this.close(
            Error(`Expression worker failed three startups: ${error}`),
          );
      }
      if (started && this.jobs[0] === job) this.jobs.shift();
    }
    this.draining = false;
  }
  private finish(job: Job, reply: Reply) {
    if (reply.kind === "empty") return job.reject(new EmptyResult(job.request));
    if (reply.kind === "error")
      return job.reject(
        reply.byteLimit
          ? new ValueSizeError(reply.byteLimit)
          : Error(reply.message),
      );
    if (reply.kind !== "value") throw Error("Expected evaluation result.");
    const value = JSON.parse(reply.json);
    job.resolve(
      job.request.boundary === "placeholder" && typeof value !== "string"
        ? reply.json
        : value,
    );
  }
  private retire() {
    if (this.generation) {
      this.termination = this.generation.stop();
      this.generation = undefined;
    }
    return this.termination;
  }
  private abort = () => {
    void this.close(Error("Workflow evaluation aborted."));
  };
  async close(reason = Error("Workflow evaluator closed.")) {
    this.stopped ??= reason;
    this.signal.removeEventListener("abort", this.abort);
    for (const job of this.jobs.splice(0)) job.reject(this.stopped);
    await this.retire();
  }
}
