import { getHeapStatistics } from "node:v8";
import { parentPort, resourceLimits, workerData } from "node:worker_threads";
import jsonata from "jsonata";
import { removed } from "./workflow-expression.ts";
import {
  asJson,
  type Boundary,
  serialized,
  spreadBytes,
  ValueSizeError,
  valueBytes,
} from "./workflow-value.ts";

export type Init = { sources: string[]; defines: [string, string][] };
export type Request = {
  source: string;
  registration?: number;
  sources?: string[];
  bindings: Record<string, unknown>;
  boundary: Boundary;
  skipped: string[];
};
export type Reply =
  | { kind: "ready" | "started" }
  | { kind: "value"; json: string }
  | { kind: "error"; message: string; byteLimit?: number };

function chunk(value: unknown, size: number) {
  if (!Number.isInteger(size) || size <= 0)
    throw Error("$chunk needs a positive integer size.");
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const result = [];
  for (let i = 0; i < list.length; i += size)
    result.push(list.slice(i, i + size));
  return result;
}

function emptyResult(req: Request, guard: boolean) {
  if (guard) return "false";
  if (req.boundary === "spread" && !req.skipped.length) return "[]";
  const names = req.skipped.length
    ? `; skipped: ${req.skipped.join(", ")}`
    : "";
  throw Error(`Empty ${req.boundary} result${names}.`);
}

function compile(source: string) {
  const expr = jsonata(source, { inherited: false });
  for (const name of removed) expr.assign(name, undefined);
  expr.registerFunction("json", (value) => JSON.stringify(asJson(value)));
  expr.registerFunction("chunk", chunk);
  return expr;
}

async function start(init: Init) {
  const port = parentPort;
  if (!port) throw Error("Missing expression worker port.");
  // Node's process-wide V8 flags can override a worker's requested limit.
  // Check the effective heap before compiling any workflow expressions.
  const young = resourceLimits.maxYoungGenerationSizeMb;
  if (
    !process.versions.bun &&
    (young === undefined ||
      getHeapStatistics().heap_size_limit > (256 + young) * 1024 * 1024)
  )
    throw Error("Node flags override the expression worker heap limit.");
  const cache = new Map<string, jsonata.Expression>();
  const defines: Record<string, unknown> = Object.create(null);
  for (const source of init.sources) cache.set(source, compile(source));
  const dynamic = new Map<string, jsonata.Expression | undefined>();
  let registration: number | undefined;
  function expression(req: Request) {
    if (req.sources) {
      dynamic.clear();
      for (const source of req.sources) dynamic.set(source, undefined);
      registration = req.registration;
    }
    const original = cache.get(req.source);
    if (original) return original;
    if (req.registration !== registration || !dynamic.has(req.source))
      throw Error("Unknown expression identity.");
    let expr = dynamic.get(req.source);
    if (!expr) {
      expr = compile(req.source);
      dynamic.set(req.source, expr);
    }
    return expr;
  }
  for (const [name, source] of init.defines) {
    const expr = cache.get(source);
    if (expr?.ast().type !== "lambda")
      throw Error("Expected a validated function literal.");
    defines[name] = await expr.evaluate(undefined, defines);
  }
  const truth = jsonata("$boolean($value)");
  async function evaluate(req: Request) {
    const expr = expression(req);
    const raw = await expr.evaluate(undefined, { ...defines, ...req.bindings });
    const guard = req.boundary === "when" || req.boundary === "until";
    if (raw === undefined) return emptyResult(req, guard);
    const value = asJson(raw);
    if (req.boundary === "spread")
      return serialized(Array.isArray(value) ? value : [value], spreadBytes);
    const json = serialized(value, valueBytes);
    if (guard)
      return JSON.stringify(await truth.evaluate(undefined, { value }));
    return json;
  }
  port.on("message", async (req: Request) => {
    port.postMessage({ kind: "started" } satisfies Reply);
    try {
      port.postMessage({
        kind: "value",
        json: await evaluate(req),
      } satisfies Reply);
    } catch (error) {
      const msg = (error as { message?: unknown } | null)?.message;
      port.postMessage({
        kind: "error",
        byteLimit: error instanceof ValueSizeError ? error.limit : undefined,
        message:
          typeof msg === "string"
            ? msg.slice(0, 2048)
            : "Expression evaluation failed.",
      } satisfies Reply);
    }
  });
  port.postMessage({ kind: "ready" } satisfies Reply);
}
await start(workerData);
