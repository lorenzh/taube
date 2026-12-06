// Worker thread that evaluates the JSONata expressions of one workflow run.
// The main thread stops it when an evaluation overruns.
import { parentPort, workerData } from "node:worker_threads";
import jsonata from "jsonata";

type Request = {
  id: number;
  source: string;
  vars: Record<string, unknown>;
  max: number;
};

const unavailable = (name: string) => () => {
  throw new Error(`$${name} is not available in a workflow.`);
};
const base: Record<string, unknown> = {
  json: (value: unknown) => JSON.stringify(value),
  chunk: (list: unknown, size: unknown) => {
    const items = list === undefined ? [] : Array.isArray(list) ? list : [list];
    if (!Number.isInteger(size) || (size as number) < 1)
      throw new Error("$chunk needs a size of at least 1.");
    const chunks: unknown[][] = [];
    for (let at = 0; at < items.length; at += size as number)
      chunks.push(items.slice(at, at + (size as number)));
    return chunks;
  },
};
for (const name of ["eval", "now", "millis", "random", "shuffle"])
  base[name] = unavailable(name);

// A define entry may call the entries before it.
const defines: [string, string][] = workerData.define;
const ready = (async () => {
  for (const [name, source] of defines)
    base[name] = await jsonata(source).evaluate(undefined, base);
})();

/** Reject what JSON cannot carry instead of turning it into null. */
function check(value: unknown, path: string) {
  if (
    typeof value === "function" ||
    (value !== null &&
      typeof value === "object" &&
      ("_jsonata_lambda" in value || "_jsonata_function" in value))
  )
    throw new Error(`${path} is a function, not a value.`);
  if (typeof value === "number" && !Number.isFinite(value))
    throw new Error(`${path} is not a finite number.`);
  if (Array.isArray(value))
    value.forEach((item, index) => {
      check(item, `${path}[${index}]`);
    });
  else if (value !== null && typeof value === "object")
    for (const [key, item] of Object.entries(value))
      check(item, `${path}.${key}`);
}

const compiled = new Map<string, ReturnType<typeof jsonata>>();
let queue: Promise<void> = ready.catch(() => {});

parentPort?.on("message", ({ id, source, vars, max }: Request) => {
  queue = queue.then(async () => {
    parentPort?.postMessage({ id, started: true });
    try {
      await ready;
      let expression = compiled.get(source);
      if (!expression) {
        expression = jsonata(source);
        compiled.set(source, expression);
      }
      const value = await expression.evaluate(undefined, { ...base, ...vars });
      if (value === undefined) parentPort?.postMessage({ id, empty: true });
      else {
        check(value, "The result");
        const json = JSON.stringify(value);
        // The bound holds before the value reaches the engine or the journal.
        if (Buffer.byteLength(json) > max)
          throw new Error(
            `The result has ${Buffer.byteLength(json)} bytes; the bound is ${max}.`,
          );
        parentPort?.postMessage({ id, json });
      }
    } catch (error) {
      parentPort?.postMessage({
        id,
        error: (error as Error)?.message ?? String(error),
      });
    }
  });
});
