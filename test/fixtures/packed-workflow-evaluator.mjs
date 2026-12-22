import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const { WorkflowEvaluator } = await import(pathToFileURL(process.argv[2]));
const mode = process.env.WORKER_FIXTURE_MODE;
const recursion = "($f := function($n){$n = 0 ? 0 : $f($n-1)}; $f(10000000))";
const regex = "$contains($text, /^(a+)+$/)";
const range = "[1..1000000].($ * $)";
const increment = "function($x){$x+1}";
const normal = "$inc($n)";
const defs = new Map([
  [recursion, { refs: [] }],
  [regex, { refs: ["text"] }],
  [range, { refs: [] }],
  [normal, { refs: ["inc", "n"] }],
  [increment, { refs: [], literal: true }],
]);
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const run = new WorkflowEvaluator(defs, { inc: increment }, controller.signal);
function submit(source, n) {
  return run.evaluate(source, "transform", { n, text: `${"a".repeat(34)}!` });
}
const generations = () =>
  readFileSync("generations", "utf8").trim().split("\n").length;
try {
  if (mode === "stale-start") {
    const first = submit(normal, 0);
    const queued = submit(normal, 7);
    await assert.rejects(first, /exceeded 1 second/);
    assert.equal(await queued, 8);
    assert.equal(readFileSync("late-start", "utf8"), "sent\n");
    assert.equal(generations(), 2);
  } else if (mode === "dynamic-restart") {
    assert.equal(await submit(normal, 0), 1);
    const dynamic = "$inc($n) * 2";
    const registered = new Map([[dynamic, { refs: ["inc", "n"] }]]);
    await run.withExpressions(registered, async () => {
      assert.equal(await submit(dynamic, 2), 6);
      const timeout = submit(dynamic, 3);
      const queued = submit(dynamic, 4);
      await assert.rejects(timeout, /exceeded 1 second/);
      assert.equal(await queued, 10);
    });
    await assert.rejects(submit(dynamic, 5), /validated expression/);
    assert.equal(await submit(normal, 5), 6);
    assert.equal(generations(), 2);
  } else if (mode === "queue") {
    const jobs = [
      normal,
      recursion,
      normal,
      normal,
      regex,
      normal,
      normal,
      normal,
    ];
    const results = await Promise.allSettled(jobs.map(submit));
    for (const [i, r] of results.entries()) {
      if (jobs[i] === normal)
        assert.deepEqual(r, { status: "fulfilled", value: i + 1 });
      else assert.match(r.reason.message, /exceeded 1 second/);
    }
    assert.equal(generations(), 3);
    await assert.rejects(
      submit(range, 0),
      /exceeded 1 second|serialized bytes/,
    );
  } else if (mode === "heap-override") {
    await assert.rejects(
      submit(normal, 1),
      /override the expression worker heap limit/,
    );
  } else if (mode === "heap") {
    const [pressure, queued] = await Promise.allSettled([
      submit(normal, 0),
      submit(normal, 1),
    ]);
    assert.equal(
      pressure.status,
      "rejected",
      "heap pressure unexpectedly succeeded",
    );
    assert.equal(
      pressure.reason.code,
      "ERR_WORKER_OUT_OF_MEMORY",
      `heap guard: ${pressure.reason.message} (generations: ${generations()})`,
    );
    assert.deepEqual(queued, { status: "fulfilled", value: 2 });
    assert.equal(generations(), 2);
  } else if (mode === "startup-death" || mode.endsWith("signal")) {
    const reason = mode.endsWith("signal")
      ? /aborted/
      : /failed three startups/;
    const pending = [submit(recursion, 0), submit(normal, 1)];
    await Promise.all(pending.map((job) => assert.rejects(job, reason)));
    await assert.rejects(submit(normal, 2), reason);
    assert.equal(generations(), mode.endsWith("signal") ? 1 : 3);
  } else {
    assert.equal(await submit(normal, 3), 4);
    assert.equal(generations(), 2);
  }
  console.log(process.version, mode);
} finally {
  await run.close();
}
