// Limit the injected fs binding and the receipt barrier to this workflow engine.
const { existsSync, readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { isMainThread } = require("node:worker_threads");
if (isMainThread && process.argv[2] === "workflow") {
  const journal = pathToFileURL(
    resolve(__dirname, "../../src/workflow-journal.ts"),
  ).href;
  const shim = pathToFileURL(resolve(__dirname, "journal-fault.mjs")).href;
  require("node:module").registerHooks({
    resolve(name, ctx, next) {
      if (name === "node:fs" && ctx.parentURL === journal)
        return { shortCircuit: true, url: shim };
      return next(name, ctx);
    },
  });
  const proto = require("../../src/workflow-evaluator.ts").WorkflowEvaluator
    .prototype;
  const evaluate = proto.evaluate;
  proto.evaluate = async function (source, boundary, values, ...rest) {
    if (boundary === "placeholder" && values.item === "second") {
      for (let i = 0; i < 500; i++) {
        if (existsSync("pids") && readFileSync("pids", "utf8").endsWith("\n"))
          break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    return evaluate.call(this, source, boundary, values, ...rest);
  };
}
