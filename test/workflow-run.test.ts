import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { terminalReply } from "../src/workflow-dispatch.ts";
import { runWorkflow } from "../src/workflow-run.ts";
import {
  checkedValue,
  lastReplyValue,
  stubValue,
} from "../src/workflow-schema.ts";
import { validateWorkflow } from "../src/workflow-validate.ts";
import { noCaller } from "./fixtures/caller-env.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
let cwd: string;
const node = Bun.which("node") as string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "workflow-run-"));
  await writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({ agents: { fixture: { argv: [node] } } }),
  );
});
afterEach(async () => {
  await rm(cwd, { force: true, recursive: true });
});
async function program(steps: object, extra = {}) {
  const p = await validateWorkflow(
    JSON.stringify({ version: 1, steps, ...extra }),
    cwd,
  );
  expect(p.result.problems).toEqual([]);
  return p;
}
test("extracts only the final candidate and never takes a nested fragment", () => {
  for (const s of ['{"a":"[}"}', '[{"x":"\\""}]'])
    expect(lastReplyValue(`example {} answer ${s}`)).toEqual(JSON.parse(s));
  for (const final of [
    '{broken: {"ok":1}}',
    '[{"ok":1}',
    '{ invalid ] {"ok":1} }',
    "{unclosed",
    '"quoted {fragment}"',
    "\n```json\n42\n```",
    "\n```json\nmalformed\n```",
    "false",
    "null",
    "[false]",
  ]) {
    expect(() =>
      checkedValue({ type: "object" }, lastReplyValue(`{}\n${final}`)),
    ).toThrow();
  }
  const start = performance.now();
  expect(() => lastReplyValue(`{}${"[ x ".repeat(262144)}`)).toThrow();
  expect(performance.now() - start).toBeLessThan(2000);
});
test("schema values honor nested JSON constraints, Unicode lengths and ordinary object keys", () => {
  const value = JSON.parse(
    '{"__proto__":"p","prototype":"q","constructor":"r"}',
  );
  const schema = {
    type: "object",
    const: value,
    required: Object.keys(value),
    additionalProperties: { enum: ["p", "q", "r"] },
  };
  expect(checkedValue(schema, value)).toEqual(value);
  expect(stubValue({ type: "array", minItems: 1, items: schema })).toEqual([
    value,
  ]);
  for (const [s, v] of [
    [{ type: ["integer", "null"] }, 1.5],
    [{ type: "string", maxLength: 1 }, "ab"],
    [{ type: "array", maxItems: 0 }, [1]],
    [{ type: "number", maximum: 1 }, 2],
  ] as const)
    expect(() => checkedValue(s, v as never)).toThrow();
  expect(checkedValue({ type: "string", maxLength: 1 }, "🕊")).toBe("🕊");
});
test("spread keeps successes and failures in input order under bounded concurrency", async () => {
  const fan = {
    agent: "fixture",
    spread: "[0..4]",
    when: "true",
    prompt: ["$", "{$index}:$", "{$item}"].join(""),
    minOk: 2,
  };
  let active = 0,
    peak = 0;
  const ids = new Set<string>();
  const dispatch = async (
    turn: import("../src/workflow-dispatch.ts").WorkflowTurn,
  ) => {
    ids.add(turn.requestId);
    peak = Math.max(peak, ++active);
    const i = Number(turn.prompt.split(":")[0]);
    await Bun.sleep((5 - i) * 6);
    active--;
    if (i % 2 === 0) throw Error(`bad${i}`);
    return {
      sessionId: turn.requestId,
      native: turn.requestId,
      reply: turn.prompt,
    };
  };
  const p = await program({ fan }, { limits: { concurrency: 3 } });
  const r = await runWorkflow(p, { cwd, edits: false, dispatch });
  expect(r.output).toEqual({
    fan: {
      ok: [1, 3].map((i) => ({ index: i, item: i, value: `${i}:${i}` })),
      errors: [0, 2, 4].map((i) => ({ index: i, item: i, error: `bad${i}` })),
    },
  });
  expect(peak).toBe(3);
  expect(ids.size).toBe(5);
  for (const [minOk, spread, status] of [
    [undefined, "[0..1]", "failed"],
    [undefined, "[]", "completed"],
    [1, "[]", "failed"],
  ] as const) {
    const r = await runWorkflow(
      await program({ fan: { ...fan, minOk, spread } }),
      { cwd, edits: false, dispatch },
    );
    expect(r.status).toBe(status);
    if (minOk === 1)
      expect(r.error).toContain("Empty spread cannot satisfy minOk 1");
  }
});
test("a local loop shares latest sessions through aliases and opens self only once", async () => {
  const p = await program({
    loop: {
      repeat: { max: 3, until: "$round=2" },
      steps: {
        a: { agent: "fixture", continue: "a", prompt: "one" },
        b: { continue: "a", prompt: "two" },
        c: { continue: "a", prompt: "three" },
      },
    },
  });
  const sources: (string | undefined)[] = [];
  const r = await runWorkflow(p, {
    cwd,
    edits: false,
    dispatch: async (t) => {
      sources.push(t.sessionId);
      return { sessionId: t.requestId, native: "peer", reply: t.prompt };
    },
  });
  expect(sources).toEqual([
    undefined,
    "d0001",
    "d0002",
    "d0003",
    "d0004",
    "d0005",
  ]);
  expect(r.output).toEqual({
    loop: { count: 2, done: true, last: { a: "one", b: "two", c: "three" } },
  });
});
test("stubs exercise spread, exhausted rounds and skipped conversations without dispatch", async () => {
  const p = await program({
    loop: {
      repeat: { max: 2 },
      steps: {
        fan: {
          agent: "fixture",
          spread: "[1,2]",
          prompt: "x",
          schema: { type: "array" },
        },
      },
    },
  });
  for (const stub of [{}, { fan: [7] }]) {
    const r = await runWorkflow(p, {
      cwd,
      edits: false,
      stub,
      dispatch: async () => {
        throw Error("unexpected child");
      },
    });
    expect(r.totals.dispatches).toBe(0);
    expect(r.output).toEqual({
      loop: {
        count: 2,
        done: false,
        last: {
          fan: {
            errors: [],
            ok: [1, 2].map((item, index) => ({
              index,
              item,
              value: stub.fan ?? [],
            })),
          },
        },
      },
    });
  }
  const bad = await program({
    a: { agent: "fixture", when: "false", prompt: "x" },
    b: { continue: "a", prompt: "b" },
  });
  expect(
    (await runWorkflow(bad, { cwd, edits: false, stub: {} })).error,
  ).toContain("no conversation");
});

async function cli(args: string[], source: string) {
  const child = Bun.spawn(
    [
      node,
      resolve(import.meta.dir, "../src/cli.ts"),
      "workflow",
      "run",
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        ...noCaller,
        CODEX_THREAD_ID: "fixture-caller",
        HOME: cwd,
        LOSOFT_TAUBE_HOME: cwd,
        TAUBE_OFFLINE: "1",
        NODE_OPTIONS: `--require=${join(cwd, "capture.cjs")}`,
      },
      stdin: new Blob([source]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(err).toBe("");
  return { code, result: JSON.parse(out) };
}
test("CLI restores durable history, resets configured edit allowances and confirms each turn's mode", async () => {
  const root = join(cwd, "adapters", "claude-acp");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "active.json"),
    JSON.stringify({
      manifest: {
        id: "claude-acp",
        name: "Claude",
        version: "1.0.0",
        description: "fixture",
        distribution: {
          npx: { package: "@agentclientprotocol/claude-agent-acp@1.0.0" },
        },
      },
      installation: {
        version: "1.0.0",
        command: node,
        args: [resolve(import.meta.dir, "../fixtures/workflow-peer.ts"), cwd],
        env: {},
      },
    }),
  );
  await writeFile(
    join(cwd, "config.json"),
    JSON.stringify({
      defaults: {
        allow: ["edit"],
        targets: { claude: { mode: "auto", allow: ["execute"] } },
      },
    }),
  );
  await writeFile(
    join(cwd, "capture.cjs"),
    'if(process.argv[2]==="dispatch") require("node:fs").appendFileSync("argv",JSON.stringify(process.argv.slice(2))+"\\n")',
  );
  const source = JSON.stringify({
    version: 1,
    steps: {
      a: { agent: "claude", prompt: "start" },
      b: {
        continue: "a",
        readOnly: true,
        prompt: "review",
        schema: { type: "object", required: ["count"] },
      },
      c: { continue: "a", prompt: "final" },
    },
  });
  for (const on of [false, true]) {
    await writeFile(join(cwd, "trace"), "");
    await writeFile(join(cwd, "argv"), "");
    const { code, result } = await cli(
      ["-", ...(on ? ["--accept-edits"] : [])],
      source,
    );
    expect(result.error).toBeNull();
    expect(code).toBe(0);
    expect(result.output.b).toEqual({ count: 3 });
    expect(result.totals).toMatchObject({ dispatches: 4, schemaRetries: 1 });
    const rows = (await readFile(join(cwd, "trace"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(new Set(rows.map((r) => r.pid)).size).toBe(4);
    expect(new Set(rows.map((r) => r.native)).size).toBe(1);
    expect(rows.map((r) => r.history.length)).toEqual([1, 2, 3, 4]);
    const edit = on ? "acceptEdits" : "default";
    expect(rows.map((r) => r.mode)).toEqual([edit, "default", "default", edit]);
    expect(rows.every((r) => r.depth === "1" && r.owner === result.runId)).toBe(
      true,
    );
    const argv = (await readFile(join(cwd, "argv"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(argv).toHaveLength(4);
    for (const [i, args] of argv.entries()) {
      expect(args).toContain("--no-allow");
      expect(args).toContain("--installed-only");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("deny");
      expect(args[args.indexOf("--request-id") + 1]).toBe(`d000${i + 1}`);
      expect(args).toContain(
        on && (i === 0 || i === 3) ? "--accept-edits" : "--no-accept-edits",
      );
    }
  }
  const denied = await cli(
    ["-"],
    JSON.stringify({
      version: 1,
      steps: { a: { agent: "claude", prompt: "request permission" } },
    }),
  );
  expect(denied.code).toBe(1);
  expect(denied.result.error).toMatch(/permission/i);
  const ro = JSON.stringify({
    version: 1,
    steps: {
      a: {
        agent: "claude",
        readOnly: true,
        prompt: "start",
        schema: { type: "object" },
      },
    },
  });
  const r = await cli(["-", "--accept-edits"], ro);
  expect(r.result.status).toBe("completed");
  const args = (await readFile(join(cwd, "argv"), "utf8"))
    .trim()
    .split("\n")
    .slice(-2)
    .map((l) => JSON.parse(l));
  for (const a of args) {
    expect(a).toContain("--no-allow");
    expect(a).toContain("--no-accept-edits");
  }
});
test("CLI loads a stub file, requires inputs and emits one run result", async () => {
  await writeFile(join(cwd, "capture.cjs"), "");
  const src = JSON.stringify({
    version: 1,
    inputs: { n: "number" },
    steps: { a: { agent: "fixture", prompt: "x", schema: { type: "array" } } },
  });
  await writeFile(join(cwd, "s.json"), '{"a":[42]}');
  expect((await cli(["-", "--stub"], src)).code).toBe(2);
  const a = await cli(["-", "--input", "n=4", "--stub", "s.json"], src);
  expect(a.result.output).toEqual({ a: [42] });
  expect(a.result.totals.dispatches).toBe(0);
  expect(
    (await cli(["-", "--stub", "--input", "n=4"], src)).result.output,
  ).toEqual({ a: [] });
});

test("an unexpected queued receipt is a failed child turn", () => {
  expect(() =>
    terminalReply(
      0,
      JSON.stringify({ sessionId: "s", status: "queued", messageId: "q" }),
      "",
    ),
  ).toThrow("queued");
});
test("run keeps own JSON data keys through schema output and worker bindings", async () => {
  const keys = ["constructor", "prototype", "__proto__"];
  const data = Object.fromEntries(keys.map((k) => [k, "ordinary text"]));
  const p = await program(
    {
      a: {
        agent: "fixture",
        prompt: "data",
        schema: { type: "object", required: keys },
      },
      b: { transform: "$a" },
    },
    { output: "$b" },
  );
  const result = await runWorkflow(p, {
    cwd,
    edits: false,
    dispatch: async () => ({
      sessionId: "s",
      native: "n",
      reply: JSON.stringify(data),
    }),
  });
  expect(result.output).toEqual(data);
  expect(Object.getPrototypeOf(result.output)).toBe(Object.prototype);
});
