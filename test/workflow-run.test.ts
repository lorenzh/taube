import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import reviewOwnership from "../plugins/taube/skills/taube-docs/references/examples/review-ownership.json";
import { sessionRecordName } from "../src/sessions.ts";
import { terminalReply } from "../src/workflow-dispatch.ts";
import { defaultLimits } from "../src/workflow-format.ts";
import { createRun, type WorkflowJournal } from "../src/workflow-journal.ts";
import { checkJournalBytes } from "../src/workflow-lifecycle.ts";
import { runWorkflow } from "../src/workflow-run.ts";
import {
  checkedValue,
  lastReplyValue,
  stubValue,
} from "../src/workflow-schema.ts";
import { validateWorkflow } from "../src/workflow-validate.ts";
import { git } from "../src/worktree.ts";
import { noCaller } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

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
    [],
    false,
    { planAtRun: true },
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
  expect(lastReplyValue(`${"[] ".repeat(2001)}{"final":true}`)).toEqual({
    final: true,
  });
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
  const r = await runWorkflow(p, { cwd, edits: true, dispatch });
  expect(r.output).toEqual({
    fan: {
      ok: [1, 3].map((i) => ({
        index: i,
        item: i,
        worktree: null,
        value: `${i}:${i}`,
      })),
      errors: [0, 2, 4].map((i) => ({
        index: i,
        item: i,
        worktree: null,
        error: `bad${i}`,
      })),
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
      { cwd, edits: true, dispatch },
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
    afterLoop: { continue: "a", prompt: "last" },
  });
  const sources: (string | undefined)[] = [];
  const r = await runWorkflow(p, {
    cwd,
    edits: true,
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
    "d0006",
  ]);
  expect(r.output).toEqual({
    afterLoop: "last",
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
              worktree: null,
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

function startCli(
  args: string[],
  source: string,
  depth?: string,
  caller: string | null = "fixture-caller",
) {
  return Bun.spawn(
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
        CODEX_THREAD_ID: caller ?? undefined,
        TAUBE_DISPATCHER: "codex:fixture-caller",
        TAUBE_WORKFLOW_DEPTH: depth,
        TAUBE_TEST_CALLER_TOOLS: "1",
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
}
async function readResult(child: ReturnType<typeof startCli>) {
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const result = JSON.parse(out);
  if (result.runId) expect(err.startsWith(result.runId)).toBe(true);
  else expect(err).toBe("");
  return { code, result };
}
async function cli(args: string[], source: string) {
  return readResult(startCli(args, source));
}
async function installPeer(peer = "workflow-peer.ts", args = [cwd]) {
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
        args: [resolve(import.meta.dir, "../fixtures", peer), ...args],
        env: {},
      },
    }),
  );
}
async function peerRows(file = join(cwd, "trace")) {
  return (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

async function capturePreparation(dropResumed = false) {
  await writeFile(
    join(cwd, "capture.cjs"),
    `
    if (process.argv[2] === "dispatch" && process.send) {
      const send = process.send.bind(process);
      process.send = (message, callback) => {
        if (message.workflowPrepared) {
          const { native, resumed, sessionId } = message.workflowPrepared;
          if (resumed && ${dropResumed}) {
            callback(null);
            return true;
          }
          require("node:fs").appendFileSync(
            require("node:path").join(process.env.LOSOFT_TAUBE_HOME, "acp-order"),
            JSON.stringify({ event: "prepared", native, resumed, sessionId }) + "\\n"
          );
        }
        return send(message, callback);
      };
    }
  `,
  );
}

test("bundled review ownership sends focused repair in round one and keeps the second verifier blind", async () => {
  await installPeer();
  await capturePreparation();
  const { code, result } = await cli(
    ["-", "--accept-edits"],
    JSON.stringify(reviewOwnership),
  );
  expect(result.error).toBeNull();
  expect(code).toBe(0);
  expect(result.output.count).toBe(2);

  const [implement, verify, repair, implementAgain, verifyAgain] =
    await peerRows();
  expect(await peerRows()).toHaveLength(5);
  expect(implement.history).toEqual([
    "Correct broken local links in README.md. Preserve any repairs already made.",
  ]);
  expect(repair.history.at(-1)).toBe(
    "Address the verifier's findings: LINK_FINDING_01",
  );
  expect(implementAgain.history.at(-1)).toBe(
    "Check the updated README.md for any remaining broken local links.",
  );
  expect(repair.native).toBe(implement.native);
  expect(implementAgain.native).toBe(implement.native);
  expect(verifyAgain.native).not.toBe(verify.native);
  expect(verifyAgain.native).not.toBe(implement.native);
  expect(verifyAgain.history).toEqual(verify.history);
  expect(verifyAgain.history[0]).toContain(
    "Independently check the current README.md",
  );
  for (const row of [implement, repair, implementAgain])
    expect(row.mode).toBe("acceptEdits");
  for (const row of [verify, verifyAgain]) expect(row.mode).toBe("default");

  const order = await peerRows(join(cwd, "acp-order"));
  const expected = [implement, verify, repair, implementAgain, verifyAgain];
  expect(order.map((row) => row.event)).toEqual([
    "new",
    "mode",
    "prepared",
    "prompt",
    "new",
    "mode",
    "prepared",
    "prompt",
    "load",
    "mode",
    "prepared",
    "prompt",
    "load",
    "mode",
    "prepared",
    "prompt",
    "new",
    "mode",
    "prepared",
    "prompt",
  ]);
  expect(order.map((row) => row.native)).toEqual(
    expected.flatMap((row) => Array(4).fill(row.native)),
  );
  expect(
    order.filter((row) => row.event === "prepared").map((row) => row.sessionId),
  ).toEqual(expected.map((row) => row.session));

  // Only a step that can send a focused message defers its prompt size.
  const started = (await peerRows(join(result.journal, "events.jsonl"))).filter(
    (row) => row.type === "dispatch_started",
  );
  expect(
    started.map((row) => [row.path, row.data.promptBytes === null]),
  ).toEqual([
    ["rounds#1.implement", true],
    ["rounds#1.verify", false],
    ["rounds#1.repair", true],
    ["rounds#2.implement", true],
    ["rounds#2.verify", false],
  ]);
  expect(started[1].data.promptBytes).toBe(
    Buffer.byteLength(verify.history[0]),
  );
});

const schemaOpening = {
  agent: "claude",
  continue: "owner",
  prompt: "OPEN_SCHEMA",
  followUpPrompt: `NEW_FINDING_\${$round}`,
  schema: { type: "object", required: ["count"] },
};

test("focused messages keep schema validation and send changed schemas through generated steps", async () => {
  await installPeer();
  await capturePreparation();
  const child = {
    steps: {
      loop: {
        repeat: { max: 2 },
        steps: { owner: schemaOpening },
      },
      verify: {
        continue: "owner",
        prompt: "OPEN_DO_NOT_SEND",
        followUpPrompt: "CHANGED_FINDING",
        schema: { type: "object", properties: { count: { minimum: 4 } } },
      },
    },
  };
  const { code, result } = await cli(
    ["-"],
    JSON.stringify({
      version: 1,
      steps: {
        allowed: { agent: "claude", when: "false", prompt: "unused" },
        generated: { workflow: JSON.stringify(child) },
      },
    }),
  );
  expect(result.error).toBeNull();
  expect(code).toBe(0);
  const rows = await peerRows();
  expect(new Set(rows.map((row) => row.native)).size).toBe(1);
  expect(rows.map((row) => row.history.at(-1))).toEqual([
    'OPEN_SCHEMA\n\nReturn JSON matching this schema:\n{"type":"object","required":["count"]}',
    "NEW_FINDING_2",
    expect.stringMatching(/^Correct your final JSON value\./),
    'CHANGED_FINDING\n\nReturn JSON matching this schema:\n{"type":"object","properties":{"count":{"minimum":4}}}',
  ]);
  expect(result.output.generated.verify).toEqual({ count: 4 });
  expect(result.totals.schemaRetries).toBe(1);
});

test.each(["refuse", "wrong-id", "missing-ack", "unconfirmed-mode"])(
  "workflow preparation stops prompt delivery after %s",
  async (fault) => {
    await installPeer();
    await capturePreparation(fault === "missing-ack");
    if (fault === "unconfirmed-mode") await writeFile(join(cwd, fault), "");
    else if (fault !== "missing-ack")
      await writeFile(join(cwd, "load-fault"), fault);
    const { code, result } = await cli(
      ["-"],
      JSON.stringify({
        version: 1,
        steps: {
          open: { agent: "claude", prompt: "OPEN_ONLY" },
          follow: {
            continue: "open",
            ...(fault === "missing-ack" && { timeout: 5 }),
            prompt: "UNAUTHORIZED_FRESH_START",
            followUpPrompt: "PRIVATE_FINDING",
          },
        },
      }),
    );
    expect(code).toBe(1);
    expect(String(result.error)).toContain(
      {
        refuse: "Recorded history unavailable",
        "wrong-id": "did not confirm the requested conversation",
        "missing-ack": "exceeded step timeout",
        "unconfirmed-mode": "mode",
      }[fault],
    );
    const rows = await peerRows();
    expect(rows.map((row) => row.history)).toEqual([["OPEN_ONLY"]]);
    expect(
      (await peerRows(join(cwd, "acp-order"))).filter(
        (row) => row.event === "new",
      ),
    ).toHaveLength(1);
    const events = await peerRows(join(result.journal, "events.jsonl"));
    expect(
      events.filter(
        (row) => row.path === "follow" && row.type === "prompt_selected",
      ),
    ).toEqual([]);
    expect(
      events.find(
        (row) => row.path === "follow" && row.type === "dispatch_finished",
      )?.data.promptDelivered,
    ).toBe(false);
    expect((await continueCli(result.runId)).code).toBe(1);
    expect(await peerRows()).toHaveLength(1);
  },
);

test("focused continuation restores model and effort before prompt delivery", async () => {
  await installPeer("resume-agent.ts", ["selection-edit-modes"]);
  await writeFile(join(cwd, "capture.cjs"), "");
  const { code, result } = await cli(
    ["-"],
    JSON.stringify({
      version: 1,
      steps: {
        open: {
          agent: "claude",
          model: "fixture/v1",
          effort: "deep thought",
          prompt: "OPEN_SELECTION",
        },
        verify: {
          continue: "open",
          prompt: "OPEN_RECHECK",
          followUpPrompt: "FOCUSED_SELECTION",
        },
      },
    }),
  );
  expect(result.error).toBeNull();
  expect(code).toBe(0);
  const trace = await peerRows();
  const prompts = trace.filter((row) => row.method === "session/prompt");
  expect(prompts.map((row) => row.params.prompt[0].text)).toEqual([
    "OPEN_SELECTION",
    "FOCUSED_SELECTION",
  ]);
  expect(prompts[1].params.sessionId).toBe(prompts[0].params.sessionId);
  const resume = trace.filter((row) => row.pid === prompts[1].pid);
  expect(resume.map((row) => row.method)).toEqual([
    "initialize",
    "session/load",
    "session/set_config_option",
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
  ]);
  expect(resume.slice(2, 5).map((row) => row.params.value)).toEqual([
    "fixture/v1",
    "deep thought",
    "default",
  ]);
});

test("workflow continue resends uncertain schema without duplicating a delivered focused prompt", async () => {
  await installPeer();
  await capturePreparation();
  const { result } = await cli(
    ["-"],
    JSON.stringify({
      version: 1,
      steps: {
        loop: {
          repeat: { max: 2 },
          steps: {
            owner: {
              ...schemaOpening,
              followUpPrompt: "PAUSE_FOCUSED_FINDING",
            },
          },
        },
      },
    }),
  );
  expect(result.status).toBe("failed");
  const [, delivered] = await peerRows();
  const eventPath = join(result.journal, "events.jsonl");
  const turnPath = join(cwd, "turns", `${delivered.session}.ndjson`);
  const last = (await peerRows(join(result.journal, "events.jsonl"))).find(
    (event) =>
      event.type === "dispatch_finished" && event.path === "loop#2.owner",
  );
  const sessionPath = join(
    cwd,
    "sessions",
    sessionRecordName({
      id: delivered.session,
      dispatcher: result.runId,
      requestId: last.data.requestId,
    }),
  );
  const files = [eventPath, turnPath, sessionPath];
  const saved = await Promise.all(files.map((file) => readFile(file, "utf8")));
  const uncertain = (text: string) =>
    text.replaceAll(/"promptDelivered"\s*:\s*true/g, '"promptDelivered":null');
  const events = saved[0]
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const event of events)
    if (event.type === "dispatch_finished" && event.path === "loop#2.owner")
      event.data.promptDelivered = null;
  await writeFile(
    eventPath,
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
  );
  await writeFile(turnPath, uncertain(saved[1]));
  await writeFile(sessionPath, uncertain(saved[2]));
  const blocked = await continueCli(result.runId);
  expect(blocked.code).toBe(1);
  expect(blocked.err).toContain("Delivery unresolved");
  expect(await peerRows()).toHaveLength(2);
  await Promise.all(files.map((file, i) => writeFile(file, saved[i])));
  const resumed = await continueCli(result.runId);
  expect(resumed.code, resumed.err).toBe(0);
  const rows = await peerRows();
  expect(new Set(rows.map((row) => row.native)).size).toBe(1);
  expect(rows.map((row) => row.history.at(-1))).toEqual([
    expect.stringContaining("OPEN_SCHEMA"),
    "PAUSE_FOCUSED_FINDING",
    expect.stringMatching(/^Finish.*\n\nReturn JSON matching this schema:/),
  ]);
});

async function localCommand(...args: string[]) {
  const proc = Bun.spawn(
    [node, resolve(import.meta.dir, "../src/cli.ts"), ...args],
    {
      cwd,
      env: {
        ...process.env,
        ...noCaller,
        CODEX_THREAD_ID: "fixture-caller",
        HOME: cwd,
        LOSOFT_TAUBE_HOME: cwd,
        TAUBE_OFFLINE: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code, err).toBe(0);
  if (args[0] === "sessions" && args[1] === "list") return [JSON.parse(out)];
  return out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
async function checkWorkflowBindings(runId: string) {
  const [snapshot] = await localCommand(
    "sessions",
    "list",
    "--output",
    "json",
    "--dispatcher",
    runId,
  );
  const steps = ["a", "b", "b", "c"];
  const records = snapshot.sessions.sort(
    (a: { requestId: string }, b: { requestId: string }) =>
      a.requestId.localeCompare(b.requestId),
  );
  expect(records.map((s: { workflow: unknown }) => s.workflow)).toEqual(
    steps.map((step) => ({ runId, step })),
  );
  const [watched] = await localCommand(
    "sessions",
    "watch",
    "--id",
    records[3].id,
    "--dispatcher",
    runId,
  );
  expect(watched.sessions[0].workflow).toEqual({ runId, step: "c" });
  await localCommand(
    "sessions",
    "resume",
    records[3].id,
    "--dispatcher",
    runId,
    "--prompt",
    "manual",
    "--output",
    "json",
  );
  const [after] = await localCommand(
    "sessions",
    "list",
    "--output",
    "json",
    "--dispatcher",
    runId,
  );
  expect(
    after.sessions.find(
      (s: { resumedFromSessionId: string }) =>
        s.resumedFromSessionId === records[3].id,
    )?.workflow,
  ).toEqual({ runId, step: "c" });
}
test("CLI restores durable history, resets configured edit allowances and confirms each turn's mode", async () => {
  await installPeer();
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
    expect(rows.every((r) => !r.inheritedStep)).toBe(true);
    await checkWorkflowBindings(result.runId);
    expect(result.totals.dispatches).toBe(rows.length);
    expect(new Set(rows.map((r) => r.pid)).size).toBe(4);
    expect(new Set(rows.map((r) => r.native)).size).toBe(1);
    expect(rows.map((r) => r.history.length)).toEqual([1, 2, 3, 4]);
    expect(rows[2].history[2]).toStartWith("Correct your final JSON value.");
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
    ["-", "--accept-edits"],
    JSON.stringify({
      version: 1,
      steps: {
        a: { agent: "claude", readOnly: true, prompt: "request permission" },
      },
    }),
  );
  expect(denied.code).toBe(1);
  expect(denied.result.status).toBe("failed");
  expect(denied.result.totals).toMatchObject({
    dispatches: 1,
    retries: 0,
    schemaRetries: 0,
  });
  const [journal] = await localCommand(
    "workflow",
    "journal",
    denied.result.runId,
  );
  expect(journal.events).toContainEqual(
    expect.objectContaining({
      type: "dispatch_finished",
      data: expect.objectContaining({
        failure: expect.objectContaining({ code: "permission_required" }),
      }),
    }),
  );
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
test("workflow continuation rejects substituted recorded launcher provenance", async () => {
  await installPeer();
  await writeFile(
    join(cwd, "capture.cjs"),
    `
    if (process.argv[2] === "dispatch" && process.argv.includes("--session")) {
      const fs = require("node:fs");
      const dir = require("node:path").join(process.env.LOSOFT_TAUBE_HOME, "sessions");
      for (const name of fs.readdirSync(dir).filter((name) => name.endsWith(".json"))) {
        const path = require("node:path").join(dir, name);
        const row = JSON.parse(fs.readFileSync(path, "utf8"));
        if (row.session?.id !== process.argv[process.argv.indexOf("--session") + 1]) continue;
        row.session.launcher.source = "worktree-override";
        fs.writeFileSync(path, JSON.stringify(row));
      }
    }
  `,
  );
  const { code, result } = await cli(
    ["-", "--accept-edits"],
    JSON.stringify({
      version: 1,
      steps: {
        open: { agent: "claude", prompt: "open" },
        verify: {
          continue: "open",
          prompt: "verify",
          followUpPrompt: "PRIVATE_FINDING",
          readOnly: true,
        },
      },
    }),
  );
  expect(code).toBe(1);
  expect(result.failure?.code).toBe("mode_unavailable");
  expect(result.error).toContain("recorded provenance: worktree-override");
  expect(
    (await readFile(join(cwd, "trace"), "utf8")).trim().split("\n"),
  ).toHaveLength(1);
});

test("workflow continue rejects changed recorded provenance before a new dispatch", async () => {
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  const first = await cli(
    ["-"],
    JSON.stringify({
      version: 1,
      steps: {
        opened: { agent: "claude", prompt: "open" },
        interruption: { transform: "$error('stop before follow-up')" },
        follow: { continue: "opened", prompt: "verify" },
      },
    }),
  );
  expect(first.result.totals.dispatches).toBe(1);
  const dir = join(cwd, "sessions");
  const [name] = (await readdir(dir)).filter((file) => file.endsWith(".json"));
  const file = join(dir, name);
  const record = JSON.parse(await readFile(file, "utf8"));
  record.session.launcher.source = "worktree-override";
  await writeFile(file, JSON.stringify(record));
  // Model an interruption after the opening prompt and before the next step.
  const path = join(first.result.journal, "events.jsonl");
  const history = (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const finished = history.find((event) => event.type === "run_finished");
  finished.data.status = "interrupted";
  const stopped = history.filter((event) => event.path !== "interruption");
  stopped.forEach((event, index) => {
    event.seq = index + 1;
  });
  await writeFile(
    path,
    `${stopped.map((event) => JSON.stringify(event)).join("\n")}\n`,
  );
  const manifestPath = join(first.result.journal, "run.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.status = "interrupted";
  manifest.lastSeq = stopped.length;
  delete manifest.result;
  await writeFile(manifestPath, JSON.stringify(manifest));

  const resumed = await continueCli(first.result.runId);
  expect(resumed.code).toBe(1);
  expect(resumed.result, resumed.err).toMatchObject({
    failure: { code: "mode_unavailable" },
    totals: { dispatches: 1 },
  });
  const events = await readFile(
    join(first.result.journal, "events.jsonl"),
    "utf8",
  );
  expect(events).not.toContain('"run_continued"');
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
  const manifest = JSON.parse(
    await readFile(join(a.result.journal, "run.json"), "utf8"),
  );
  expect(manifest).toMatchObject({
    runId: a.result.runId,
    dispatcher: a.result.runId,
    epoch: 1,
    inputs: { n: 4 },
    workflow: JSON.parse(src),
    status: "completed",
  });
  const published = JSON.parse(
    await readFile(join(a.result.journal, manifest.result.file), "utf8"),
  );
  expect(published.result).toEqual(a.result);
  expect(published.terminalSeq).toBe(manifest.lastSeq);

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
    edits: true,
    dispatch: async () => ({
      sessionId: "s",
      native: "n",
      reply: JSON.stringify(data),
    }),
  });
  expect(result.output).toEqual(data);
  expect(Object.getPrototypeOf(result.output)).toBe(Object.prototype);
});

const promptStep = { agent: "fixture", prompt: "hello" };
function failedReceipt(code: string, delivered: unknown, status = "failed") {
  return JSON.stringify({
    status,
    exitCode: 1,
    promptDelivered: delivered,
    error: "fixture failure",
    failure: { code },
  });
}
test("only terminal undelivered transient failures admit a retry", async () => {
  const p = await program({ a: promptStep });
  const eligible = [
    "adapter_launch_failed",
    "adapter_exited",
    "transport_closed",
    "queue_timeout",
  ];
  const permanent = [
    failedReceipt("auth_required", false),
    failedReceipt("unknown", false),
    ...[true, null, undefined, "false"].map((value) =>
      failedReceipt("adapter_exited", value),
    ),
    ...["interrupted", "queued", "refused"].map((status) =>
      failedReceipt("adapter_exited", false, status),
    ),
    "",
    "{unfinished",
  ];
  for (const [out, retry] of [
    ...eligible.map((code) => [failedReceipt(code, false), true] as const),
    ...permanent.map((out) => [out, false] as const),
  ]) {
    let calls = 0;
    const r = await runWorkflow(p, {
      cwd,
      edits: true,
      dispatch: async (t) => {
        if (++calls === 1) return terminalReply(1, out, "");
        return { sessionId: t.requestId, native: "fixture", reply: "ok" };
      },
    });
    expect(r.totals.dispatches).toBe(retry ? 2 : 1);
    expect(r.status).toBe(retry ? "completed" : "failed");
  }
});
test("concurrent spreads and nested loops share the last admission", async () => {
  const fan = { ...promptStep, spread: "[1,2,3]" };
  const loop = (steps: object) => ({ repeat: { max: 2 }, steps });
  for (const steps of [{ fan }, { outer: loop({ inner: loop({ fan }) }) }]) {
    const limit = "outer" in steps ? 5 : 2;
    const p = await program(steps, { limits: { maxDispatches: limit } });
    const ids: string[] = [];
    const result = await runWorkflow(p, {
      cwd,
      edits: true,
      dispatch: async (t) => {
        ids.push(t.requestId);
        await Bun.sleep(5);
        return { sessionId: t.requestId, native: t.requestId, reply: "ok" };
      },
    });
    expect(ids).toEqual(
      Array.from({ length: limit }, (_, i) => `d000${i + 1}`),
    );
    expect(result.totals.dispatches).toBe(limit);
    expect(result.error).toEqual({
      code: "limit_reached",
      limit: "maxDispatches",
      path: limit === 2 ? "fan[2]" : "outer#1.inner#2.fan[2]",
    });
  }
});
test("correction and transport retry each consume one admission", async () => {
  const p = await program(
    { a: { ...promptStep, schema: { type: "array" } } },
    { limits: { maxDispatches: 3 } },
  );
  const turns: [string, string | undefined][] = [];
  const r = await runWorkflow(p, {
    cwd,
    edits: true,
    dispatch: async (t) => {
      turns.push([t.requestId, t.sessionId]);
      if (turns.length === 2)
        return terminalReply(1, failedReceipt("adapter_exited", false), "");
      return { sessionId: t.requestId, native: "n", reply: "{}" };
    },
  });
  expect(turns).toEqual([
    ["d0001", undefined],
    ["d0002", "d0001"],
    ["d0003", "d0001"],
  ]);
  expect(r.totals).toEqual({ dispatches: 3, retries: 1, schemaRetries: 1 });
  expect(r.error).toMatchObject({ limit: "maxDispatches" });
});
test("fixed byte, execution and spread limits also apply to stubs", async () => {
  const run = async (steps: object, extra = {}, stub = {}) =>
    runWorkflow(await program(steps, extra), { cwd, edits: false, stub });
  const oversized = "x".repeat(1048576);
  expect(
    (await run({ a: { ...promptStep, prompt: "é".repeat(131073) } })).error,
  ).toContain("256 KiB");
  expect((await run({ a: promptStep }, {}, { a: oversized })).error).toContain(
    "1048576",
  );
  const spread = { ...promptStep, spread: "[1..10]" };
  expect(
    (await run({ fan: spread }, { limits: { maxSpread: 9 } })).error,
  ).toMatchObject({ limit: "maxSpread" });
  expect(
    (await run({ fan: spread }, {}, { fan: "x".repeat(850000) })).error,
  ).toMatchObject({ limit: "spreadBytes" });
  const loop = (steps: object) => ({ repeat: { max: 20 }, steps });
  const nested = {
    outer: loop({ inner: loop({ fan: { ...promptStep, spread: "[1..30]" } }) }),
  };
  expect(
    (await run(nested, { limits: { maxRounds: 20, maxSpread: 30 } })).error,
  ).toMatchObject({ limit: "maxExecutions" });
  checkJournalBytes(256 * 1024 * 1024, "step");
  expect(() => checkJournalBytes(256 * 1024 * 1024 + 1, "step")).toThrow(
    "journalBytes",
  );
});
test("oversized raw reply fails before schema correction", async () => {
  const p = await program({ a: { ...promptStep, schema: { type: "object" } } });
  const r = await runWorkflow(p, {
    cwd,
    edits: true,
    dispatch: async (t) => ({
      sessionId: t.requestId,
      native: "peer",
      reply: `${" ".repeat(1048576)}{}`,
    }),
  });
  expect(r.error).toContain("1 MiB");
  expect(r.totals.dispatches).toBe(1);
});

type PeerPids = {
  dispatch: number;
  adapter: number;
  descendant: number;
  owner: string;
  session: string;
};
async function peerPids(): Promise<PeerPids[]> {
  for (let i = 0; i < 500; i++) {
    const data = await readFile(join(cwd, "pids"), "utf8").catch(() => "");
    if (data.endsWith("\n"))
      return data
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row));
    await Bun.sleep(20);
  }
  throw Error("Fixture peer did not receive the prompt.");
}
async function expectStopped(row: PeerPids, owner: string) {
  expect(row.owner).toBe(owner);
  expect(row.session).toBeTruthy();
  expect(row.session).not.toBe(owner);
  for (const pid of [row.dispatch, row.adapter, row.descendant]) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(
      () => undefined,
    );
    // An orphaned zombie has exited and is waiting for the host reaper.
    expect(stat === undefined || stat.includes(") Z ")).toBe(true);
  }
}
async function fixtureRun(steps: object, limits = {}) {
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  return startCli(["-"], JSON.stringify({ version: 1, steps, limits }));
}
test
  .skipIf(process.platform !== "linux")
  .each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "%s drains dispatch, adapter and marked descendant before printing",
  async (signal) => {
    const child = await fixtureRun({ a: { agent: "claude", prompt: "hold" } });
    const rows = await peerPids();
    child.kill(signal);
    const { code, result } = await readResult(child);
    expect(code).toBe(130);
    expect(result.status).toBe("interrupted");
    await expectStopped(rows[0], result.runId);
  },
);
test.skipIf(process.platform !== "linux").each([false, true])(
  "forces an unresponsive dispatch, second interrupt %s",
  async (second) => {
    const child = await fixtureRun({ a: { agent: "claude", prompt: "hold" } });
    const [row] = await peerPids();
    process.kill(row.dispatch, "SIGSTOP");
    const start = performance.now();
    child.kill("SIGINT");
    if (second) {
      await Bun.sleep(150);
      child.kill("SIGINT");
    }
    const { code, result } = await readResult(child);
    const elapsed = performance.now() - start;
    expect(code).toBe(130);
    if (second) expect(elapsed).toBeLessThan(8000);
    else expect(elapsed).toBeGreaterThanOrEqual(9900);
    await expectStopped(row, result.runId);
  },
);
test
  .skipIf(process.platform !== "linux")
  .each(["killed", "timeout", "failure"] as const)(
  "reaps a received %s dispatch without replay",
  async (mode) => {
    const child = await fixtureRun(
      { a: { agent: "claude", prompt: mode === "failure" ? "fault" : "hold" } },
      { runTimeout: mode === "timeout" ? 3 : 25 },
    );
    const [row] = await peerPids();
    if (mode === "killed") process.kill(row.dispatch, "SIGKILL");
    const { code, result } = await readResult(child);
    expect(code).toBe(1);
    expect(result.totals.dispatches).toBe(1);
    expect(await peerPids()).toHaveLength(1);
    if (mode === "timeout")
      expect(result.error).toEqual({
        code: "limit_reached",
        limit: "runTimeout",
        path: "a",
      });
    await expectStopped(row, result.runId);
  },
);
test.skipIf(process.platform !== "linux")(
  "a timed out element leaves its successful sibling intact",
  async () => {
    await installPeer();
    // With three concurrent runs pinned to one CPU, both deadlines expired
    // before the fast peer received a prompt. Start the timeout exercise only
    // once the held process tree and the fast reply are both observable.
    // Keep the real step timers, cancellation and process cleanup in the CLI.
    await writeFile(
      join(cwd, "capture.cjs"),
      `
      if (process.argv[2] === "workflow" && process.argv[3] === "run") {
        const {existsSync} = require("node:fs");
        const original = global.setTimeout;
        const timers = new Set();
        global.setTimeout = (fn, delay, ...args) => {
          const timer = original(fn, delay, ...args);
          if (delay === 3000) timers.add(timer);
          return timer;
        };
        const limit = Date.now() + 12000;
        const gate = setInterval(() => {
          for (const timer of timers) timer.refresh();
          if ((existsSync("pids") && existsSync("trace")) || Date.now() >= limit) {
            clearInterval(gate);
            global.setTimeout = original;
            timers.clear();
          }
        }, 50);
        gate.unref();
      }
    `,
    );
    const child = startCli(
      ["-"],
      JSON.stringify({
        version: 1,
        steps: {
          fan: {
            agent: "claude",
            spread: '["hold","ok"]',
            prompt: ["$", "{$item}"].join(""),
            minOk: 1,
            timeout: 3,
          },
        },
      }),
    );
    const { code, result } = await readResult(child);
    if (code !== 0) {
      const events = result.journal
        ? await peerRows(join(result.journal, "events.jsonl"))
        : [];
      const fan = events.find((e) => e.type === "spread_joined")?.data;
      // Report only classifications. Raw errors can include prompts and paths.
      const items = [0, 1].map((index) => {
        if (fan?.ok.some((r: { index: number }) => r.index === index))
          return "success";
        const failure = fan?.errors.find(
          (r: { index: number }) => r.index === index,
        );
        if (!failure) return "no outcome";
        return failure.error.includes("step timeout")
          ? "step timeout"
          : "failed";
      });
      const delivered = await Bun.file(join(cwd, "trace")).exists();
      expect(
        code,
        JSON.stringify({
          status: result.status,
          items,
          fastPromptReceived: delivered,
        }),
      ).toBe(0);
    }
    const [row] = await peerPids();
    expect(result.output.fan.ok.map((r: { index: number }) => r.index)).toEqual(
      [1],
    );
    expect(result.output.fan.errors[0].index).toBe(0);
    expect(result.output.fan.errors[0].error).toContain("step timeout");
    await expectStopped(row, result.runId);
  },
);
test("inherited depth two refuses invocation before a dispatch", async () => {
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  const { code, result } = await readResult(
    startCli(
      ["-"],
      JSON.stringify({
        version: 1,
        steps: { a: { agent: "claude", prompt: "hello" } },
      }),
      "2",
    ),
  );
  expect(code).toBe(1);
  expect(result.error).toMatchObject({
    code: "limit_reached",
    limit: "dynamicDepth",
  });
  expect(result.totals.dispatches).toBe(0);
});

test("journal output reservation failure propagates the size ceiling before completion", async () => {
  const p = await program({ a: promptStep });
  let attempted = false;
  const r = await runWorkflow(p, {
    cwd,
    edits: false,
    stub: {},
    event: (type) => {
      if (type !== "run_output") return;
      attempted = true;
      checkJournalBytes(256 * 1024 * 1024 + 1, "a");
    },
  });
  expect(attempted).toBe(true);
  expect(r.status).toBe("failed");
  expect(r.error).toEqual({
    code: "limit_reached",
    limit: "journalBytes",
    path: "a",
  });
});

test("pre-delivery adapter exit consumes an attempt while the peer receives one prompt", async () => {
  await writeFile(join(cwd, "fail-initialize-once"), "");
  const child = await fixtureRun({ a: { agent: "claude", prompt: "start" } });
  const { code, result } = await readResult(child);
  expect(code).toBe(0);
  expect(result.totals).toMatchObject({ dispatches: 2, retries: 1 });
  const trace = await readFile(join(cwd, "trace"), "utf8");
  expect(trace.trim().split("\n")).toHaveLength(1);
});
test.skipIf(process.platform !== "linux")(
  "dispatch budget stops an active sibling and its descendants",
  async () => {
    const child = await fixtureRun(
      {
        fan: {
          agent: "claude",
          spread: '["hold","await sibling","refused"]',
          prompt: ["$", "{$item}"].join(""),
        },
      },
      { maxDispatches: 2, concurrency: 2 },
    );
    const [row] = await peerPids();
    const { code, result } = await readResult(child);
    expect(code).toBe(1);
    expect(result.totals.dispatches).toBe(2);
    expect(result.error).toEqual({
      code: "limit_reached",
      limit: "maxDispatches",
      path: "fan[2]",
    });
    await expectStopped(row, result.runId);
  },
);
test.skipIf(process.platform !== "linux")(
  "workflow stop uses the run channel and reaps its fixture dispatch",
  async () => {
    const child = await fixtureRun(
      { a: { agent: "claude", prompt: "hold" } },
      { runTimeout: 20 },
    );
    const [row] = await peerPids();
    const stop = Bun.spawn(
      [
        node,
        resolve(import.meta.dir, "../src/cli.ts"),
        "workflow",
        "stop",
        row.owner,
      ],
      {
        cwd,
        env: { ...process.env, LOSOFT_TAUBE_HOME: cwd },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await stop.exited).toBe(0);
    expect(JSON.parse(await new Response(stop.stdout).text())).toEqual({
      stopping: true,
    });
    const { code, result } = await readResult(child);
    expect(code).toBe(130);
    expect(result.status).toBe("interrupted");
    await expectStopped(row, result.runId);
  },
);

async function fixtureRepo() {
  const repo = join(cwd, "repo"),
    sub = join(repo, "sub");
  await mkdir(sub, { recursive: true });
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Fixture");
  await git(repo, "config", "user.email", "fixture@example.invalid");
  await writeFile(join(sub, "tracked"), "original");
  await writeFile(join(repo, ".gitignore"), "ignored\n.worktrees/\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "fixture");
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  return { repo, sub };
}
test("live checkout resolves an offline-deferred relative launcher before any prompt", async () => {
  const { repo, sub } = await fixtureRepo();
  await writeFile(
    join(sub, ".acpxrc.json"),
    JSON.stringify({
      agents: { relative: { argv: ["./peer"] } },
    }),
  );
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "relative launcher config");
  const source = JSON.stringify({
    version: 1,
    steps: {
      first: { agent: "claude", prompt: "would otherwise run" },
      deferred: { agent: "relative", prompt: "unavailable" },
    },
  });
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = cwd;
  try {
    const offline = await validateWorkflow(source, sub, [], false, {
      worktree: true,
    });
    expect(offline.result.ok).toBe(true);
    expect(offline.result.warnings[0]).toContain("unverified mode");
  } finally {
    process.env.LOSOFT_TAUBE_HOME = previous;
  }
  const { code, result } = await cli(["-", "--cwd", sub, "--worktree"], source);
  expect(code).toBe(1);
  expect(result).toMatchObject({
    failure: { code: "mode_unavailable" },
    totals: { dispatches: 0 },
    error: expect.stringContaining("steps.deferred (relative, edits-off"),
  });
});

test("a run snapshots its checkout once and schema corrections use each element's relative cwd", async () => {
  const { repo, sub } = await fixtureRepo();
  const source = JSON.stringify({
    version: 1,
    steps: {
      prep: { agent: "claude", prompt: "write snapshot fixture" },
      fan: {
        agent: "claude",
        worktree: true,
        spread: "[1..3]",
        prompt: "element",
        schema: { type: "object" },
      },
    },
  });
  const { result, code } = await cli(
    ["-", "--cwd", sub, "--accept-edits", "--worktree"],
    source,
  );
  expect(code, result.error).toBe(0);
  expect(result.worktree.branch).toBe(`taube/${result.runId}`);
  expect(await git(repo, "status", "--porcelain")).toBe("");
  expect(await readFile(join(sub, "tracked"), "utf8")).toBe("original");
  const base = (await git(result.worktree.path, "rev-parse", "HEAD")).trim();
  expect(await git(result.worktree.path, "log", "-1", "--format=%s")).toBe(
    "taube: state before fan\n",
  );
  const trace = (await readFile(join(cwd, "trace"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const { index, worktree, value } of result.output.fan.ok) {
    expect(worktree.branch).toBe(`taube/${result.runId}.fan.${index}`);
    expect(value).toEqual({ count: 2 });
    expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(base);
    expect(await readFile(join(worktree.path, "sub/tracked"), "utf8")).toBe(
      "edited",
    );
    expect(await readFile(join(worktree.path, "sub/added"), "utf8")).toBe(
      "new",
    );
    expect(await Bun.file(join(worktree.path, "sub/ignored")).exists()).toBe(
      false,
    );
    expect(
      trace.filter((r) => r.cwd === join(worktree.path, "sub")),
    ).toHaveLength(2);
  }
  expect(result.output.fan.ok).toHaveLength(3);
});
test("outside Git an isolated run fails before dispatch", async () => {
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  const { result, code } = await cli(
    ["-", "--worktree"],
    JSON.stringify({
      version: 1,
      steps: { a: { agent: "claude", prompt: "p" } },
    }),
  );
  expect(code).toBe(1);
  expect(result.totals.dispatches).toBe(0);
  expect(result.error).toMatch(/git repository/i);
});

test("queue timeout after creation retries in the claimed cwd with a fresh ordinary session", async () => {
  const { sub } = await fixtureRepo();
  const { startSession } = await import("../src/sessions.ts");
  const original = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = cwd;
  const holder = await startSession("fixture", sub, "other");
  try {
    await writeFile(
      join(cwd, "config.json"),
      JSON.stringify({ maxSessions: 1, queueTimeoutMs: 100 }),
    );
    await writeFile(
      join(cwd, "capture.cjs"),
      `if(process.argv[2]==="dispatch" && process.argv.includes("d0002")) require("node:fs").writeFileSync(require("node:path").join(process.env.LOSOFT_TAUBE_HOME,"config.json"),"{}");`,
    );
    const source = JSON.stringify({
      version: 1,
      steps: {
        fan: {
          agent: "claude",
          worktree: true,
          spread: "[1]",
          prompt: "element",
        },
      },
    });
    const { result, code } = await cli(
      ["-", "--cwd", sub, "--worktree"],
      source,
    );
    expect(code, result.error).toBe(0);
    const { listSessions } = await import("../src/sessions.ts");
    const rows = (await listSessions()).filter(
      (s) => s.dispatcher === result.runId,
    );
    const creator = rows.find((s) => s.requestId === "d0001");
    const retry = rows.find((s) => s.requestId === "d0002");
    expect(creator?.failure?.code).toBe("queue_timeout");
    expect(retry?.workflow).toEqual({ runId: result.runId, step: "fan[0]" });
    const [tree] = await localCommand(
      "workflow",
      "watch",
      "--all",
      "--id",
      result.runId,
    );
    expect(tree.nodes[0].children[0].worktree).toEqual(
      result.output.fan.ok[0].worktree,
    );
    const admin = (
      await git(
        result.output.fan.ok[0].worktree.path,
        "rev-parse",
        "--absolute-git-dir",
      )
    ).trim();
    await writeFile(
      join(admin, "taube.json"),
      JSON.stringify({ rootSessionId: "different-fixture" }),
    );
    const [reconnected] = await localCommand(
      "workflow",
      "watch",
      "--all",
      "--id",
      result.runId,
    );
    expect(reconnected.nodes[0].children[0].worktree).toBeNull();
    expect(retry?.worktree).toBeUndefined();
    expect(retry?.cwd).toBe(join(String(creator?.worktree?.path), "sub"));
    expect(result.output.fan.ok[0].worktree).toEqual({
      path: creator?.worktree?.path,
      branch: creator?.worktree?.branch,
    });
  } finally {
    await holder.finish("completed", 0);
    if (original === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = original;
  }
});

test("repeated and long spread paths get bounded distinct branches even for failed elements", async () => {
  const { sub } = await fixtureRepo();
  const id = `fan${"x".repeat(104)}`;
  const fan = {
    agent: "claude",
    worktree: true,
    spread: "[1]",
    minOk: 0,
    prompt: "malformed schema response",
    schema: { type: "object" },
  };
  const source = JSON.stringify({
    version: 1,
    limits: { schemaRetries: 0 },
    steps: { [id]: fan, loop: { repeat: { max: 2 }, steps: { nested: fan } } },
  });
  const { code, result } = await cli(["-", "--cwd", sub, "--worktree"], source);
  expect(code, result.error).toBe(0);
  const events = (await readFile(join(result.journal, "events.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const joins = events.filter((e) => e.type === "spread_joined");
  expect(joins.map((e) => e.path)).toEqual([
    id,
    "loop#1.nested",
    "loop#2.nested",
  ]);
  const branches = joins.map((e) => e.data.errors[0].worktree.branch);
  expect(new Set(branches).size).toBe(3);
  for (const branch of branches) {
    expect(branch.length).toBeLessThanOrEqual(135);
    expect(
      await git(sub, "show-ref", "--verify", `refs/heads/${branch}`),
    ).toContain(branch);
  }
});

test("repeat carries shrinking and growing lists, with lexical state and round scopes", async () => {
  const state = {
    init: '{"open":[1,2],"closed":[]}',
    next: '{"open": [$state.open[$ > $picked]], "closed": $append($state.closed,$picked)}',
  };
  const p = await program({
    outer: {
      repeat: { max: 4, state, until: "$count($state.open)=0" },
      steps: {
        inner: {
          repeat: { max: 1 },
          steps: { itemValue: { transform: "$state.open[0]" } },
        },
        shadow: {
          repeat: {
            max: 1,
            state: { init: '{"n":$state.open[0]}', next: '{"n":$state.n+1}' },
          },
          steps: { numberValue: { transform: "$state.n" } },
        },
        picked: { transform: "$inner.last.itemValue" },
      },
    },
  });
  const result = await runWorkflow(p, { cwd, edits: false });
  expect(result.output).toMatchObject({
    outer: {
      count: 2,
      done: true,
      state: { open: [], closed: [1, 2] },
      last: {
        picked: 2,
        inner: { state: { open: [2], closed: [1] } },
        shadow: { state: { n: 3 } },
      },
    },
  });
});

test("repeat checks object, empty, own-key and serialized size boundaries", async () => {
  for (const [init, next, reason] of [
    ["[]", "{}", "state.init must produce an object"],
    ["null", "{}", "state.init must produce an object"],
    ["$inputs.initial[false]", "{}", "Empty state.init"],
    ["{}", "$state.missing", "Empty state.next"],
    ["{}", "false", "state.next must produce an object"],
    ["$inputs.initial", "{}", "missing initial key constructor"],
    ["{}", '{"data":$pad("x",1048576)}', "serialized bytes"],
  ]) {
    const p = await program(
      {
        loop: {
          repeat: {
            max: 1,
            state: {
              init,
              next,
            },
          },
          steps: { ok: { transform: "true" } },
        },
      },
      {
        inputs: { initial: { type: "json", default: { constructor: "data" } } },
      },
    );
    expect((await runWorkflow(p, { cwd, edits: false })).error).toContain(
      reason,
    );
  }
  const p = await program({
    loop: {
      repeat: { max: 1, state: { init: "{}", next: "{}" } },
      steps: { ok: { transform: "true" } },
    },
  });
  expect((await runWorkflow(p, { cwd, edits: false })).output).toMatchObject({
    loop: { state: {} },
  });
});

const declareTarget = { agent: "fixture", prompt: "unused", when: "false" };
const fixtureStep = { agent: "fixture", prompt: "unused" };
test("dynamic validation rejects the entire generated workflow before executing a child", async () => {
  for (const [generated, reason] of [
    [{ steps: { a: fixtureStep }, limits: { maxRounds: 5 } }, "unknown-key"],
    [{ steps: { a: { ...fixtureStep, timeout: 3 } } }, "timeout"],
    [{ steps: { a: { ...fixtureStep, agent: "foreign" } } }, "target"],
    [
      {
        steps: {
          a: { repeat: { max: 3 }, steps: { x: { transform: "true" } } },
        },
      },
      "repeat-max",
    ],
    [{ steps: { a: { transform: "$inputs.unknown" } } }, "unknown-input"],
    [{ steps: { a: { continue: "declared", prompt: "test" } } }, "continue"],
    [{ steps: { a: { ...fixtureStep, continue: "a" } } }, "self-continuation"],
    [{ steps: { declared: { transform: "1" } } }, "duplicate-id"],
  ] as const) {
    const p = await program(
      {
        declared: declareTarget,
        loop: {
          repeat: { max: 1 },
          steps: {
            child: { workflow: JSON.stringify(generated), readOnly: false },
          },
        },
      },
      { limits: { maxRounds: 2, stepTimeout: 2 } },
    );
    const events: string[] = [];
    const result = await runWorkflow(p, {
      cwd,
      edits: true,
      stub: {},
      event: (type) => events.push(type),
    });
    expect(result.error).toContain(reason);
    expect(result.totals.dispatches).toBe(0);
    expect(events).not.toContain("structure_checked");
  }
});

test("dynamic workflows share lexical values, defines and budgets, with local conversations", async () => {
  await installPeer();
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = cwd;
  try {
    const inner = {
      steps: {
        loop: {
          repeat: { max: 2 },
          steps: {
            again: {
              ...fixtureStep,
              agent: "claude",
              continue: "again",
              prompt: "$" + "{$inc($prior + $inputs.n)}",
            },
          },
        },
      },
      output: "$loop.last.again",
    };
    const steps = {
      declared: { ...declareTarget, agent: "claude" },
      prior: { transform: "2" },
      outer: {
        repeat: { max: 2 },
        steps: { call: { workflow: JSON.stringify(inner), readOnly: false } },
      },
    };
    const extra = {
      define: { inc: "function($x){$x+1}" },
      inputs: { n: { type: "number", default: 3 } },
    };
    const seen: (string | undefined)[] = [];
    const dispatch: NonNullable<
      Parameters<typeof runWorkflow>[1]["dispatch"]
    > = async (t) => {
      seen.push(t.sessionId);
      return { sessionId: t.requestId, native: "peer", reply: t.prompt };
    };
    const result = await runWorkflow(await program(steps, extra), {
      cwd,
      edits: true,
      dispatch,
    });
    expect(result.output).toMatchObject({ outer: { last: { call: "6" } } });
    expect(seen).toEqual([undefined, "d0001", undefined, "d0003"]);
    const limited = await runWorkflow(
      await program(steps, { ...extra, limits: { maxDispatches: 3 } }),
      { cwd, edits: true, dispatch },
    );
    expect(limited.error).toEqual({
      code: "limit_reached",
      limit: "maxDispatches",
      path: "outer#2.call/loop#2.again",
    });
  } finally {
    process.env.LOSOFT_TAUBE_HOME = previous;
  }
});

test(
  "dynamic and loop depth include enclosing execution, and executions share one counter",
  async () => {
    const dynamic = (steps: object) => ({
      workflow: JSON.stringify({ steps }),
      readOnly: false,
    });
    const leaf = { answer: { transform: "42" } };
    const two = { outer: dynamic({ middle: dynamic(leaf) }) };
    const run = async (steps: object) =>
      runWorkflow(
        await program(steps, { limits: { maxRounds: 20, maxSpread: 50 } }),
        { cwd, edits: true, stub: {} },
      );
    expect((await run(two)).output).toEqual({
      outer: { middle: { answer: 42 } },
    });
    expect((await run({ top: dynamic(two) })).error).toEqual({
      code: "limit_reached",
      limit: "dynamicDepth",
      path: "top/outer/middle",
    });
    const loop = (steps: object) => ({ repeat: { max: 20 }, steps });
    expect(
      (
        await run({
          a: loop({ b: dynamic({ c: loop({ d: loop({ e: loop(leaf) }) }) }) }),
        })
      ).error,
    ).toContain("loop-depth");
    const result = await run({
      declared: declareTarget,
      a: loop({
        b: dynamic({
          c: loop({
            fan: { ...fixtureStep, spread: "[1..30]", worktree: "shared" },
          }),
        }),
      }),
    });
    expect(result.error).toMatchObject({
      code: "limit_reached",
      limit: "maxExecutions",
    });
  },
  scaled(60000),
);

test(
  "dynamic agent openings and follow-ups honor inherited edit grants through transforms and loop values",
  async () => {
    await installPeer();
    await writeFile(join(cwd, "capture.cjs"), "");
    const calls = {
      steps: {
        open: { agent: "claude", prompt: "opening" },
        follow: {
          continue: "open",
          prompt: "follow",
          schema: { type: "object" },
        },
      },
    };
    const source = JSON.stringify({
      version: 1,
      steps: {
        declared: { agent: "claude", prompt: "unused", when: "false" },
        generated: { transform: JSON.stringify(calls) },
        saved: {
          repeat: { max: 1 },
          steps: { copy: { transform: "$generated" } },
        },
        fromTransform: { workflow: "$generated" },
        fromLoop: { workflow: "$saved.last.copy", readOnly: false },
        ancestor: {
          workflow: JSON.stringify({
            steps: { nested: { workflow: "$generated", readOnly: false } },
          }),
        },
      },
    });
    for (const flags of [["--accept-edits"], []]) {
      await writeFile(join(cwd, "trace"), "");
      const { result } = await cli(["-", ...flags], source);
      expect(result.error).toBeNull();
      const trace = (await readFile(join(cwd, "trace"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const permitted = flags.length ? "acceptEdits" : "default";
      expect(trace.map((t) => t.mode)).toEqual([
        "default",
        "default",
        "default",
        permitted,
        permitted,
        permitted,
        "default",
        "default",
        "default",
      ]);
      expect(trace.every((t) => !t.inheritedStep)).toBe(true);
      const [snapshot] = await localCommand(
        "sessions",
        "list",
        "--output",
        "json",
        "--dispatcher",
        result.runId,
      );
      expect(
        snapshot.sessions
          .map((r: { workflow: { step: string } }) => r.workflow.step)
          .sort(),
      ).toEqual(
        ["fromTransform", "fromLoop", "ancestor/nested"]
          .flatMap((prefix) =>
            ["open", "follow", "follow"].map((id) => `${prefix}/${id}`),
          )
          .sort(),
      );
    }
  },
  scaled(60000),
);

test("dynamic stub boundaries reject invalid values and unplaced writing spreads", async () => {
  for (const [workflow, grant, error] of [
    ["null", true, "JSON object"],
    ["[]", true, "JSON object"],
    ['"child"', true, "JSON object"],
    ["$inputs[false]", true, "Empty workflow"],
    ["function(){1}", true, "non-JSON"],
    ['{"steps":{},"pad":$pad("x",1048576)}', true, "serialized bytes"],
    [
      JSON.stringify({ steps: { task: { ...fixtureStep, spread: "[1]" } } }),
      true,
      "potentially writing spread",
    ],
  ] as const) {
    const p = await program({
      declared: declareTarget,
      call: { workflow, readOnly: !grant },
    });
    expect(p.result.dispatchBound).toBeNull();
    const result = await runWorkflow(p, { cwd, edits: true, stub: {} });
    expect(result.error).toContain(error);
  }
});

async function continueCli(id: string) {
  const proc = Bun.spawn(
    [
      node,
      resolve(import.meta.dir, "../src/cli.ts"),
      "workflow",
      "continue",
      id,
    ],
    {
      cwd,
      env: {
        ...process.env,
        ...noCaller,
        HOME: cwd,
        LOSOFT_TAUBE_HOME: cwd,
        TAUBE_OFFLINE: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { result: out ? JSON.parse(out) : undefined, err, code };
}
test("workflow continue on a named capped spread admits one writer and finishes only two elements in their original worktrees", async () => {
  const { sub } = await fixtureRepo();
  const workflow = {
    version: 1,
    limits: { concurrency: 2, maxDispatches: 7 },
    steps: {
      fan: {
        agent: "claude",
        worktree: true,
        maxItems: 5,
        spread:
          '["one","two","three","unfinished element A","unfinished element B"]',
        prompt: "$" + "{$item}",
      },
    },
  };
  const definitions = join(cwd, ".taube", "workflows");
  const file = join(definitions, "audit.json");
  await mkdir(definitions, { recursive: true });
  await writeFile(file, JSON.stringify(workflow));
  const { result } = await cli(
    ["audit", "--cwd", sub, "--worktree", "--accept-edits"],
    "",
  );
  // Continuation must use the recorded definition even if the named file changes.
  workflow.steps.fan.maxItems = 1;
  await writeFile(file, JSON.stringify(workflow));
  expect(result.status).toBe("failed");
  expect(result.totals.dispatches).toBe(5);
  // One child lost its terminal receipt. Its request and per-turn journal survive.
  const journal = join(cwd, "workflows", result.runId, "events.jsonl");
  const events = (await readFile(journal, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const lost = events.find(
    (e) => e.type === "dispatch_finished" && e.path === "fan[4]",
  );
  lost.data = {
    requestId: lost.data.requestId,
    status: "unknown",
    promptDelivered: null,
  };
  await writeFile(
    journal,
    `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
  // Age the element creator metadata in this private fixture home. The failed
  // run is owned by the caller dispatcher, its child records by the run ID.
  for (const name of await readdir(join(cwd, "sessions"))) {
    if (!name.endsWith(".json")) continue;
    const filename = join(cwd, "sessions", name);
    const record = await Bun.file(filename).json();
    if (!record.session.worktree) continue;
    record.session.startedAt = record.session.finishedAt =
      "2000-01-01T00:00:00.000Z";
    await writeFile(filename, JSON.stringify(record));
  }
  const [pruned] = await localCommand(
    "sessions",
    "prune",
    "--dispatcher",
    result.runId,
    "--older-than",
    "1d",
    "--apply",
  );
  expect(pruned.keptWorktrees.length).toBe(5);
  const responses = await Promise.all([
    continueCli(result.runId),
    continueCli(result.runId),
  ]);
  const winner = responses.find((r) => r.code === 0);
  expect(
    winner,
    responses.map((r) => r.result?.error ?? r.err).join("\n"),
  ).toBeDefined();
  expect(responses.filter((r) => r.code === 0)).toHaveLength(1);
  const manifest = await Bun.file(
    join(cwd, "workflows", result.runId, "run.json"),
  ).json();
  expect(manifest.workflow.steps.fan.maxItems).toBe(5);
  expect(manifest.settings).toMatchObject({ name: "audit", file });
  const [snapshot] = await localCommand("workflow", "watch", "--all", "--once");
  expect(
    snapshot.runs.find((run: { runId: string }) => run.runId === result.runId)
      ?.workflow,
  ).toEqual({ name: "audit", file });
  expect(winner?.result.totals.dispatches).toBe(7);
  expect(winner?.result.output.fan.ok).toHaveLength(5);
  const trace = (await readFile(join(cwd, "trace"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(trace).toHaveLength(7);
  for (const resumed of trace.slice(5)) {
    const original = trace.find((t) => t.native === resumed.native);
    expect(original.history[0]).toStartWith("unfinished element");
    expect(resumed.cwd).toBe(original.cwd);
    expect(resumed.history[1]).toStartWith("Finish");
  }
  expect((await continueCli(result.runId)).err).toContain("durably failed");
});

test("workflow continue restores dynamic output and round-one state while correcting the same conversation", async () => {
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  const child = {
    steps: {
      loop: {
        repeat: {
          max: 2,
          state: {
            init: '{"n":0}',
            next: '$round=1 ? {"n":$state.n+1,"extra":true} : {"n":$state.n+1}',
          },
        },
        steps: {
          report: {
            agent: "claude",
            schema: { type: "object" },
            prompt: "$" + '{$round=2 ? "pause correction" : "first"}',
          },
        },
      },
    },
    output: "$loop.state.n",
  };
  const workflow = {
    version: 1,
    steps: {
      declare: { agent: "claude", when: "false", prompt: "unused" },
      definition: { transform: JSON.stringify(child) },
      use: { workflow: "$definition" },
    },
  };
  const { result } = await cli(["-"], JSON.stringify(workflow));
  expect(result.status).toBe("failed");
  const resumed = await continueCli(result.runId);
  expect(resumed.code, resumed.result?.error ?? resumed.err).toBe(0);
  expect(resumed.result.output.use).toBe(2);
  const journal = join(cwd, "workflows", result.runId, "events.jsonl");
  const events = (await readFile(journal, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(events.filter((e) => e.type === "structure_checked")).toHaveLength(1);
  const starts = events.filter(
    (e) => e.epoch === 2 && e.type === "dispatch_started",
  );
  expect(starts.map((e) => e.path)).toEqual(["use/loop#2.report"]);
  const selected = events.find(
    (e) => e.epoch === 2 && e.type === "prompt_selected",
  );
  expect(selected.data.prompt).toStartWith("Correct");
  const trace = (await readFile(join(cwd, "trace"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(trace).toHaveLength(5);
  expect(trace[4].native).toBe(trace[3].native);
  const [tree] = await localCommand(
    "workflow",
    "watch",
    "--all",
    "--id",
    result.runId,
    "--once",
  );
  const paths: string[] = [];
  function collect(nodes: { path: string; children: never[] }[]) {
    for (const node of nodes) {
      paths.push(node.path);
      collect(node.children);
    }
  }
  collect(tree.nodes);
  expect(new Set(paths).size).toBe(paths.length);
});

async function failedAttemptFixture(
  end: Record<string, unknown> | null,
  maxDispatches = 3,
  status = "failed",
) {
  const prior = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = cwd;
  const id = `wf-${randomUUID()}`;
  try {
    await createRun(
      id,
      {
        workflow: {
          version: 1,
          steps: {
            saved: { transform: '"from source"' },
            work: { agent: "claude", prompt: "recover" },
          },
          output: "$saved",
        },
        cwd,
        inputs: {},
        settings: { edits: false },
        limits: { ...defaultLimits(), maxDispatches },
        ownerDispatcher: null,
        caller: {
          source: "provided",
          host: "codex",
          conversationId: "fixture",
        },
      },
      async (w: WorkflowJournal) => {
        w.append("step_started", "saved", {});
        w.append("step_finished", "saved", {
          status: "completed",
          value: "journal only",
          ms: 1,
        });
        w.append("step_started", "work", {});
        w.append("dispatch_started", "work", {
          runId: id,
          requestId: "d0001",
          target: "claude",
          cwd,
          prompt: "recover",
        });
        if (end)
          w.append("dispatch_finished", "work", { requestId: "d0001", ...end });
        w.append("step_finished", "work", {
          status: "failed",
          error: "fixture",
          ms: 1,
        });
        w.append("worktree_claimed", "reserved", { requestId: "d0017" });
        w.append("run_finished", null, {
          status,
          error: "fixture",
          totals: { dispatches: 1, retries: 0, schemaRetries: 0, ms: 10 },
        });
        return true;
      },
    );
  } finally {
    if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = prior;
  }
  return id;
}
const failedTransport = {
  status: "failed",
  exitCode: 1,
  failure: { code: "transport_closed" },
};
test("workflow continue restores journal-only values, charges retry and skips claim ID gaps", async () => {
  await installPeer();
  const id = await failedAttemptFixture({
    ...failedTransport,
    promptDelivered: false,
  });
  const resumed = await continueCli(id);
  expect(resumed.code, resumed.err).toBe(0);
  expect(resumed.result.output).toBe("journal only");
  expect(resumed.result.totals).toMatchObject({ dispatches: 2, retries: 1 });
  const events = (
    await readFile(join(cwd, "workflows", id, "events.jsonl"), "utf8")
  )
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(
    events
      .filter((e) => e.type === "dispatch_started")
      .map((e) => e.data.requestId),
  ).toEqual(["d0001", "d0018"]);
  const values = await localCommand("workflow", "status", id, "--values");
  expect(values[0].values.saved).toBe("journal only");
});

test("workflow continue blocks ambiguous delivery, permanent failures, spent budgets and final runs before admission", async () => {
  await installPeer();
  const cases = [
    [null, 3, "failed", "Delivery unresolved"],
    [
      { ...failedTransport, promptDelivered: null },
      3,
      "failed",
      "Delivery unresolved",
    ],
    [
      { ...failedTransport, promptDelivered: true },
      3,
      "failed",
      "Delivery unresolved",
    ],
    [
      { status: "queued", messageId: "queued" },
      3,
      "failed",
      "Delivery unresolved",
    ],
    [
      { ...failedTransport, promptDelivered: false },
      1,
      "failed",
      "maxDispatches",
    ],
    [
      {
        status: "failed",
        promptDelivered: false,
        failure: { code: "auth_required" },
      },
      3,
      "failed",
      "auth_required",
    ],
    [
      null,
      3,
      "interrupted",
      process.platform === "linux" ? "Delivery unresolved" : "unknown",
    ],
  ] as const;
  for (const [end, limit, status, reason] of cases) {
    const id = await failedAttemptFixture(end, limit, status);
    const resumed = await continueCli(id);
    expect(resumed.code).toBe(1);
    expect(resumed.err).toContain(reason);
    expect(
      await readFile(join(cwd, "workflows", id, "events.jsonl"), "utf8"),
    ).not.toContain("run_continued");
  }
  expect(await Bun.file(join(cwd, "trace")).exists()).toBe(false);
});

test("workflow continue reconciles the exact opening delivery after session metadata loss", async () => {
  await installPeer();
  const sessionId = randomUUID();
  await mkdir(join(cwd, "turns"), { mode: 0o700 });
  const file = join(cwd, "turns", `${sessionId}.ndjson`);
  const writeDelivery = (requestId: string, promptDelivered: boolean | null) =>
    writeFile(
      file,
      `${JSON.stringify({ type: "delivery", requestId, promptDelivered })}\n`,
    );
  const id = await failedAttemptFixture({
    ...failedTransport,
    sessionId,
    promptDelivered: null,
  });
  await writeDelivery("d0007", false);
  expect((await continueCli(id)).err).toContain("request identity mismatch");
  await writeDelivery("d0001", null);
  expect((await continueCli(id)).err).toContain("Delivery unresolved");
  await writeDelivery("d0001", true);
  expect((await continueCli(id)).err).toContain("Delivery unresolved");
  await writeDelivery("d0001", false);
  const resumed = await continueCli(id);
  expect(resumed.code, resumed.result?.error ?? resumed.err).toBe(0);
});

test("workflow continue consumes a finished reply when the step value was not published", async () => {
  await installPeer();
  const id = await failedAttemptFixture(
    {
      status: "completed",
      exitCode: 0,
      reply: "already finished",
      sessionId: randomUUID(),
      acpSessionId: "fixture",
      promptDelivered: true,
    },
    1,
  );
  const resumed = await continueCli(id);
  expect(resumed.code, resumed.err).toBe(0);
  expect(resumed.result.totals.dispatches).toBe(1);
  expect(await Bun.file(join(cwd, "trace")).exists()).toBe(false);
  const values = await localCommand("workflow", "status", id, "--values");
  expect(values[0].values.work).toBe("already finished");
  const dir = join(cwd, "workflows", id);
  expect(await Bun.file(join(dir, "result-1.json")).json()).toMatchObject({
    epoch: 1,
    result: { status: "failed" },
  });
  expect(await Bun.file(join(dir, "result-2.json")).json()).toMatchObject({
    epoch: 2,
    result: { status: "completed" },
  });
});

test("per-spread caps narrow audit cost and fail before admitting oversized work", async () => {
  const fan = { ...promptStep, spread: "[1,2]", schema: { type: "array" } };
  const audit = (maxItems?: number) => {
    const review = { ...fan, maxItems };
    return {
      rounds: {
        repeat: { max: 2 },
        steps: { fan: review, verify: review, check: review },
      },
    };
  };
  const limits = { maxSpread: 16, schemaRetries: 1 };
  const global = await program(audit(), { limits });
  expect(global.result.dispatchBound).toBe(384);
  expect(global.result.warnings).toHaveLength(1);
  const p = await program(audit(1), { limits });
  expect(p.result.dispatchBound).toBe(24);
  expect(p.result.warnings).toEqual([]);
  const empty = await program({ fan: { ...fan, spread: "[]", maxItems: 0 } });
  expect(empty.result.dispatchBound).toBe(0);
  expect(
    (await runWorkflow(empty, { cwd, edits: false, stub: {} })).output,
  ).toEqual({ fan: { ok: [], errors: [] } });
  const minimum = await program({
    fan: { ...fan, spread: "[]", maxItems: 0, minOk: 1 },
  });
  expect(
    (await runWorkflow(minimum, { cwd, edits: false, stub: {} })).error,
  ).toContain("minOk");
  const events: string[] = [];
  const oversized = await program(audit(0));
  const result = await runWorkflow(oversized, {
    cwd,
    edits: false,
    stub: {},
    event: (type) => events.push(type),
  });
  expect(result.error).toMatchObject({
    code: "limit_reached",
    limit: "maxItems",
    path: "rounds#1.fan",
  });
  expect(events).not.toContain("spread_started");
  expect(result.totals.dispatches).toBe(0);
  for (const step of [
    { ...fan, maxItems: 3 },
    { ...fan, maxItems: -1 },
    { ...fan, maxItems: 1.5 },
    { ...promptStep, maxItems: 1 },
  ]) {
    const invalid = await validateWorkflow(
      JSON.stringify({
        version: 1,
        steps: { fan: step },
        limits: { maxSpread: 2 },
      }),
      cwd,
    );
    expect(
      invalid.result.problems.some((p) => p.path === "steps.fan.maxItems"),
    ).toBe(true);
  }
});

test("path stubs join by item ID across rounds and checked workflow scopes", async () => {
  const child = {
    steps: {
      review: {
        ...promptStep,
        worktree: "shared",
        spread: '[{"id":"b"},{"id":"a"}]',
        schema: { type: "object" },
      },
    },
    output: "$merge($review.ok.{(item.id):value.note})",
  };
  // A checked child inherits the root target allowlist and edit grant.
  const p = await program(
    {
      seed: { ...promptStep, when: "false" },
      rounds: {
        repeat: {
          max: 2,
          state: {
            init: '{"history":[]}',
            next: '{"history":$append($state.history,$make)}',
          },
        },
        steps: { make: { workflow: JSON.stringify(child), readOnly: false } },
      },
    },
    { output: "$rounds.state.history" },
  );
  expect(p.result.dispatchBound).toBeNull();
  const byStep = { seed: "unused", review: { note: "fallback" } };
  const byPath = {
    "rounds#1.make/review[1]": { note: "first" },
    "rounds#2.make/review[0]": { note: "second" },
  };
  const run = (stub: object) =>
    runWorkflow(p, { cwd, edits: true, stub: { ...stub } });
  const r = await run({ $stubVersion: 1, byStep, byPath });
  expect(r.error).toBeNull();
  expect(r.output).toEqual([
    { a: "first", b: "fallback" },
    { a: "fallback", b: "second" },
  ]);
  expect(r.totals.dispatches).toBe(0);
  for (const key of [
    "rounds#0.make/review[0]",
    "rounds#3.make/review[0]",
    "rounds#1.mistake/review[0]",
    "rounds#1.make/mistake[0]",
    "rounds#1.make/review[20]",
  ]) {
    expect(
      (await run({ $stubVersion: 1, byStep, byPath: { [key]: null } })).error,
    ).toContain(key);
  }
  expect((await run({ unknown: "typo" })).error).toContain("unknown");
});

test("legacy stub reply keys remain ordinary and envelope errors identify invalid files", async () => {
  await writeFile(join(cwd, "capture.cjs"), "");
  const steps = { version: promptStep, byStep: promptStep, byPath: promptStep };
  const src = JSON.stringify({ version: 1, steps });
  const invoke = async (stub: object) => {
    await writeFile(join(cwd, "replies.json"), JSON.stringify(stub));
    return cli(["-", "--stub", "replies.json"], src);
  };
  const legacy = {
    version: 1,
    byPath: { byStep: false },
    byStep: { byPath: null },
  };
  const r = await invoke(legacy);
  expect(r.result.output).toEqual(legacy);
  expect(r.result.totals.dispatches).toBe(0);
  const preferred = await invoke({
    $stubVersion: 1,
    byStep: { version: "fallback" },
    byPath: { version: null },
  });
  expect(preferred.result.output).toEqual({
    version: null,
    byStep: "stub",
    byPath: "stub",
  });
  for (const stub of [
    { $stubVersion: 2 },
    { $stubVersion: 1, byStep: [], byPath: {} },
    { $stubVersion: 1, byStep: {} },
    { $stubVersion: 1, byStep: {}, byPath: {}, extra: 1 },
    { typo: "reply" },
  ]) {
    const invalid = await invoke(stub);
    expect(invalid.code).toBe(2);
    expect(invalid.result.runId).toBeNull();
  }
});

function workflowClient(
  args: string[],
  caller: string | null = "fixture-caller",
  dispatcher = "codex:fixture-caller",
  preload?: string,
) {
  return Bun.spawn(
    [
      node,
      ...(preload ? ["--require", preload] : []),
      resolve(import.meta.dir, "../src/cli.ts"),
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        ...noCaller,
        CODEX_THREAD_ID: caller ?? undefined,
        TAUBE_DISPATCHER: dispatcher,
        HOME: cwd,
        LOSOFT_TAUBE_HOME: cwd,
        TAUBE_OFFLINE: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}
async function clientResult(
  proc: Pick<ReturnType<typeof workflowClient>, "stdout" | "stderr" | "exited">,
) {
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, err, doc: out ? JSON.parse(out) : undefined };
}
async function detachedPeer(
  steps: object,
  timeout = 30,
  schemaRetries?: number,
) {
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  const source = JSON.stringify({
    version: 1,
    limits: { runTimeout: timeout, schemaRetries },
    steps,
  });
  const { code, result } = await cli(
    ["-", "--detach", "--permission-mode", "caller"],
    source,
  );
  expect(code, JSON.stringify(result)).toBe(0);
  expect(result).toEqual({
    runId: expect.stringMatching(/^wf-/),
    status: "running",
    journal: join(cwd, "workflows", result.runId),
  });
  const manifest = await Bun.file(join(result.journal, "run.json")).json();
  expect(manifest.caller).toEqual({
    host: "codex",
    conversationId: "fixture-caller",
    source: "detected",
  });
  return result.runId as string;
}
const askingStep = { agent: "claude", prompt: "request permission" };
async function requestsFor(id: string) {
  const result = await clientResult(
    workflowClient(["workflow", "permissions", id, "--wait"]),
  );
  expect(result.code, JSON.stringify(result.doc) + result.err).toBe(0);
  return result;
}
function answerArgs(
  id: string,
  request: { sessionId: string; requestId: string },
  option = "edit",
) {
  return [
    "sessions",
    "permission",
    request.sessionId,
    request.requestId,
    "--dispatcher",
    id,
    "--option",
    option,
  ];
}

async function restartAfterDispatch(runId: string) {
  const folder = join(cwd, "workflows", runId);
  const eventFile = join(folder, "events.jsonl");
  const manifestFile = join(folder, "run.json");
  const events = (await readFile(eventFile, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const index = events.findIndex((event) => event.type === "dispatch_finished");
  const attempt = events[index];
  const end = events.at(-1);
  if (!attempt || end?.type !== "run_finished")
    throw new Error("Missing workflow evidence.");
  const terminal = {
    ...end,
    seq: attempt.seq + 1,
    data: { ...end.data, status: "failed" },
  };
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  delete manifest.result;
  const preserved = [
    ...events.slice(0, index),
    {
      ...attempt,
      data: { ...attempt.data, reply: "stale cached reply" },
    },
    terminal,
  ];
  await writeFile(
    eventFile,
    `${preserved.map((event) => JSON.stringify(event)).join("\n")}\n`,
  );
  await writeFile(
    manifestFile,
    JSON.stringify({
      ...manifest,
      status: "failed",
      lastSeq: terminal.seq,
    }),
  );
  return continueCli(runId);
}

async function verifyRestartedQuestion(runId: string, missingReply: boolean) {
  const restarted = await restartAfterDispatch(runId);
  expect(restarted.code).toBe(missingReply ? 1 : 0);
  if (missingReply)
    expect(JSON.stringify(restarted)).toContain("correlated_reply_missing");
  else {
    expect(restarted.result.output).toEqual({ ask: "fixture text" });
    expect(restarted.result.totals.dispatches).toBe(1);
  }
}

async function preparedCorrelatedFinalGate(missingReply: boolean) {
  const hook = resolve(import.meta.dir, "fixtures/correlated-final-gate.cjs");
  await writeFile(
    join(cwd, "capture.cjs"),
    missingReply ? "" : `require(${JSON.stringify(hook)});`,
  );
  if (missingReply) await writeFile(join(cwd, "omit-correlated-reply"), "");
  return async (runId: string, child: ReturnType<typeof startCli>) => {
    if (!missingReply) await checkCorrelatedFinalGate(runId, child);
  };
}

async function checkCorrelatedFinalGate(
  runId: string,
  child: ReturnType<typeof startCli>,
) {
  const barrier = join(cwd, "correlated-final-reached");
  for (
    let attempt = 0;
    attempt < 400 && !(await Bun.file(barrier).exists());
    attempt++
  )
    await Bun.sleep(20);
  expect(await Bun.file(barrier).exists()).toBe(true);
  expect(child.exitCode).toBeNull();
  const events = await readFile(
    join(cwd, "workflows", runId, "events.jsonl"),
    "utf8",
  );
  expect(events).not.toContain('"type":"run_finished"');
  expect(events).not.toContain('"type":"step_finished"');
  await writeFile(join(cwd, "correlated-final-release"), "");
}

test.each([false, true])(
  "workflow caller sees and answers a step question (missing reply %s)",
  async (missingReply) => {
    await installPeer();
    const checkGate = await preparedCorrelatedFinalGate(missingReply);
    await writeFile(
      join(cwd, "caller-question.json"),
      JSON.stringify({
        context: "Checking the step output",
        finding: "workflow-peer.ts has two replies",
        question: "Which reply should I use?",
        kind: "text",
        recommendation: {
          text: "fixture text",
          why: "Matches the workflow contract",
        },
      }),
    );
    const child = startCli(
      ["-"],
      JSON.stringify({
        version: 1,
        steps: { ask: { agent: "claude", prompt: "request caller decision" } },
      }),
    );
    const result = readResult(child);
    try {
      let runId: string | undefined;
      const directory = join(cwd, "workflows");
      for (let attempt = 0; attempt < 160 && !runId; attempt++) {
        const entries = await readdir(directory).catch(() => []);
        const id = entries.find((entry) => entry.startsWith("wf-"));
        if (id && (await Bun.file(join(directory, id, "run.json")).exists()))
          runId = id;
        else await Bun.sleep(25);
      }
      expect(runId).toBeDefined();
      if (!runId) throw new Error("Missing workflow run.");
      const pending = await clientResult(
        workflowClient(["workflow", "questions", runId, "--wait"]),
      );
      expect(pending.code, pending.err).toBe(0);
      const [entry] = pending.doc.questions;
      expect(entry.step).toBe("ask");
      expect(entry.question.question).toBe("Which reply should I use?");
      const answer = await clientResult(
        workflowClient([
          "sessions",
          "answer",
          entry.sessionId,
          "--question-id",
          entry.question.id,
          "--text",
          "fixture text",
        ]),
      );
      expect(answer.code, answer.err).toBe(0);
      await checkGate(runId, child);
      const outcome = await result;
      expect(outcome.code).toBe(missingReply ? 1 : 0);
      const wait = await clientResult(
        workflowClient(["workflow", "wait", runId]),
      );
      expect(wait.doc.status).toBe(missingReply ? "failed" : "completed");
      const watch = await localCommand(
        "workflow",
        "watch",
        "--id",
        runId,
        "--once",
        "--all",
      );
      const replay = JSON.stringify(watch);
      if (missingReply) expect(replay).toContain("correlated_reply_missing");
      else {
        expect(outcome.result.output).toEqual({ ask: "fixture text" });
        expect(wait.doc.output).toEqual(outcome.result.output);
        expect(replay).not.toContain("fixture text");
      }
      expect(replay).not.toContain("provisional reply");
      expect(
        watch.find((line) => line.event?.type === "question_pending")?.event
          .data,
      ).toEqual({
        sessionId: entry.sessionId,
        questionId: entry.question.id,
      });
      await verifyRestartedQuestion(runId, missingReply);
    } finally {
      if (child.exitCode === null) child.kill();
      await result.catch(() => {});
    }
  },
  scaled(20_000),
);

test(
  "concurrent workflow questions settle independently before schema failure",
  async () => {
    await writeFile(
      join(cwd, "caller-question.json"),
      JSON.stringify({
        context: "Exercise the output contract",
        finding: "The fixture replies with plain text",
        question: "Proceed?",
        kind: "text",
        recommendation: { text: "proceed", why: "Verify schema rejection" },
      }),
    );
    const id = await detachedPeer(
      {
        fan: {
          ...askingStep,
          prompt: "request caller decision",
          spread: '["one","two"]',
          worktree: "shared",
          maxItems: 2,
          minOk: 0,
          schema: { type: "object" },
        },
      },
      30,
      0,
    );
    const questionArgs = ["workflow", "questions", id];
    const readPending = async () => {
      const result = await clientResult(workflowClient(questionArgs));
      expect(result.code, result.err).toBe(0);
      return result.doc.questions as {
        step: string;
        sessionId: string;
        question: { id: string };
      }[];
    };
    let pending = await readPending();
    for (let attempt = 0; pending.length !== 2 && attempt < 20; attempt++) {
      await Bun.sleep(50);
      pending = await readPending();
    }
    expect(pending.map(({ step }) => step).sort()).toEqual([
      "fan[0]",
      "fan[1]",
    ]);
    const answers = await Promise.all(
      pending.map(({ sessionId, question }) =>
        clientResult(
          workflowClient([
            "sessions",
            "answer",
            sessionId,
            "--question-id",
            question.id,
            "--text",
            "proceed",
          ]),
        ),
      ),
    );
    for (const answer of answers) expect(answer.code, answer.err).toBe(0);
    const wait = await clientResult(workflowClient(["workflow", "wait", id]));
    expect(wait.code, wait.err).toBe(0);
    const watch = await localCommand(
      "workflow",
      "watch",
      "--id",
      id,
      "--once",
      "--all",
    );
    const joined = watch.find(
      (line) => line.event?.type === "spread_joined",
    )?.event;
    expect(joined?.data).toEqual({ ok: 0, errors: 2 });
    const journal = await readFile(
      join(cwd, "workflows", id, "events.jsonl"),
      "utf8",
    );
    expect(
      journal
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((entry) => entry.type === "spread_joined")
        ?.data.errors.filter((entry: unknown) =>
          JSON.stringify(entry).includes(
            "No JSON object or array found in the reply",
          ),
        ),
    ).toHaveLength(2);
    expect(await readPending()).toEqual([]);
  },
  scaled(35_000),
);

test("detached owner survives parent exit and authorizes live requests across steps", async () => {
  const id = await detachedPeer({
    fan: {
      ...askingStep,
      spread: '["one","two"]',
      worktree: "shared",
      maxItems: 2,
    },
  });
  let requests = (await requestsFor(id)).doc.requests;
  for (let i = 0; requests.length !== 2 && i < 15; i++) {
    await Bun.sleep(50);
    requests = (await requestsFor(id)).doc.requests;
  }
  expect(requests.map((r: { step: string }) => r.step).sort()).toEqual([
    "fan[0]",
    "fan[1]",
  ]);
  expect(
    new Set(requests.map((r: { sessionId: string }) => r.sessionId)).size,
  ).toBe(2);
  const watch = await localCommand(
    "workflow",
    "watch",
    "--id",
    id,
    "--once",
    "--all",
  );
  const pending = watch.filter(
    (line) => line.event?.type === "permission_pending",
  );
  expect(pending.map((p) => p.event.data)).toEqual(
    expect.arrayContaining(
      requests.map((r: { requestId: string }) => ({ requestId: r.requestId })),
    ),
  );
  for (const request of requests) {
    expect(request.options).toContainEqual({
      optionId: "edit",
      kind: "allow_once",
    });
    expect(
      (await clientResult(workflowClient(answerArgs(id, request), "other")))
        .code,
    ).not.toBe(0);
    const wrong = answerArgs("other", request);
    expect((await clientResult(workflowClient(wrong))).code).not.toBe(0);
  }
  const listing = ["workflow", "permissions", id];
  expect((await clientResult(workflowClient(listing, "other"))).code).not.toBe(
    0,
  );
  expect(
    (await clientResult(workflowClient(listing, "fixture-caller", "other")))
      .code,
  ).not.toBe(0);
  for (const request of requests)
    expect(
      (await clientResult(workflowClient(answerArgs(id, request)))).code,
    ).toBe(0);
  const result = await clientResult(workflowClient(["workflow", "wait", id]));
  expect(result.code, JSON.stringify(result.doc)).toBe(0);
  expect(result.doc).toEqual(
    (await Bun.file(join(cwd, "workflows", id, "result-1.json")).json()).result,
  );
  expect(result.doc.output.fan.ok).toHaveLength(2);
});

test.each(["reject", "stop", "expire"])(
  "detached pending request handles %s",
  async (action) => {
    const id = await detachedPeer({ ask: askingStep }, 85);
    const [request] = (await requestsFor(id)).doc.requests;
    expect(request.step).toBe("ask");
    if (action === "stop")
      expect(
        (await clientResult(workflowClient(["workflow", "stop", id]))).doc,
      ).toEqual({ stopping: true });
    if (action === "reject")
      expect(
        (await clientResult(workflowClient(answerArgs(id, request, "reject"))))
          .code,
      ).toBe(0);
    const result = await clientResult(workflowClient(["workflow", "wait", id]));
    expect(result.code).toBe(action === "stop" ? 130 : 1);
    expect(
      (await clientResult(workflowClient(answerArgs(id, request)))).code,
    ).not.toBe(0);
    if (action !== "stop") {
      const [journal] = await localCommand("workflow", "journal", id);
      expect(
        journal.events.find(
          (e: { type: string }) => e.type === "dispatch_finished",
        ).data.failure.code,
      ).toBe(
        action === "reject" ? "permission_rejected" : "permission_required",
      );
    }
  },
  scaled(95000),
);

test("wait during a real continuation returns only the new epoch foreground result", async () => {
  const id = await detachedPeer({
    ask: { ...askingStep, prompt: "unfinished element permission" },
  });
  expect(
    (await clientResult(workflowClient(["workflow", "wait", id]))).doc.status,
  ).toBe("failed");
  const continued = clientResult(workflowClient(["workflow", "continue", id]));
  const manifest = Bun.file(join(cwd, "workflows", id, "run.json"));
  for (let i = 0; i < 100 && (await manifest.json()).epoch === 1; i++)
    await Bun.sleep(50);
  expect((await manifest.json()).epoch).toBe(2);
  const [pruned] = await localCommand(
    "sessions",
    "prune",
    "--max-bytes",
    "0",
    "--all",
    "--apply",
  );
  expect(pruned.deletedRunIds ?? []).not.toContain(id);
  const wait = workflowClient(["workflow", "wait", id]);
  const [request] = (await requestsFor(id)).doc.requests;
  expect(
    await Promise.race([wait.exited, Bun.sleep(250).then(() => "waiting")]),
  ).toBe("waiting");
  expect(
    (await clientResult(workflowClient(answerArgs(id, request)))).code,
  ).toBe(0);
  const foreground = await continued;
  expect(foreground.code, JSON.stringify(foreground.doc)).toBe(0);
  expect((await clientResult(wait)).doc).toEqual(foreground.doc);
});

test("foreground caller mode and a failed detached registration produce no running receipt", async () => {
  await writeFile(join(cwd, "capture.cjs"), "");
  const source = JSON.stringify({
    version: 1,
    steps: { value: { transform: "1" } },
  });
  const foreground = await cli(["-", "--permission-mode", "caller"], source);
  expect(foreground.code).toBe(2);
  expect(foreground.result.problems[0].message).toContain("--detach");
  await writeFile(join(cwd, "workflows"), "fixture registration obstruction");
  const worker = await clientResult(startCli(["-", "--detach"], source));
  expect(worker.code).toBe(1);
  expect(worker.doc.status).toBe("failed");
  expect(worker.doc.error).toMatch(/EEXIST|ENOTDIR/);
});

test("provided caller provenance reaches a nested granted step while read-only ancestors narrow it", async () => {
  await installPeer();
  await writeFile(join(cwd, "capture.cjs"), "");
  const identity = [
    "--caller-harness",
    "fixture-host",
    "--caller-session-id",
    "fixture-id",
  ];
  const child = JSON.stringify({ steps: { ask: askingStep } });
  const steps = {
    declared: { ...askingStep, when: "false" },
    permitted: { workflow: child, readOnly: false },
    restricted: {
      workflow: JSON.stringify({
        steps: { deeper: { workflow: child, readOnly: false } },
      }),
    },
  };
  const detached = await clientResult(
    startCli(
      ["-", "--detach", "--permission-mode", "caller", ...identity],
      JSON.stringify({ version: 1, steps, limits: { runTimeout: 30 } }),
      undefined,
      null,
    ),
  );
  const id = detached.doc.runId;
  expect(detached.code, JSON.stringify(detached.doc)).toBe(0);
  const listed = await clientResult(
    workflowClient(
      ["workflow", "permissions", id, "--wait", ...identity],
      null,
    ),
  );
  const [request] = listed.doc.requests;
  expect(request.step).toBe("permitted/ask");
  expect(
    (
      await clientResult(
        workflowClient([...answerArgs(id, request), ...identity], null),
      )
    ).code,
  ).toBe(0);
  expect(
    (await clientResult(workflowClient(["workflow", "wait", id]))).code,
  ).toBe(1);
  const [snapshot] = await localCommand(
    "sessions",
    "list",
    "--output",
    "json",
    "--dispatcher",
    id,
  );
  for (const session of snapshot.sessions) {
    expect(session.caller).toEqual({
      host: "fixture-host",
      conversationId: "fixture-id",
      source: "provided",
    });
    expect(session.permissionMode).toBe(
      session.workflow.step === "permitted/ask" ? "caller" : "deny",
    );
    expect(session.dispatcher).toBe(id);
  }
  expect(snapshot.sessions).toHaveLength(2);
});

test("permission listing returns an empty list after its 15-second wait on an active run", async () => {
  const id = await detachedPeer({ held: { agent: "claude", prompt: "hold" } });
  try {
    const start = performance.now();
    const listing = await requestsFor(id);
    expect(listing.doc).toEqual({ requests: [] });
    expect(performance.now() - start).toBeGreaterThanOrEqual(14800);
    expect(performance.now() - start).toBeLessThan(20000);
  } finally {
    await clientResult(workflowClient(["workflow", "stop", id]));
    await clientResult(workflowClient(["workflow", "wait", id]));
  }
});

test.skipIf(process.platform !== "linux")(
  "engine SIGKILL during fanout preserves finished and permission-pending turns",
  async () => {
    const id = await detachedPeer({
      fan: {
        agent: "claude",
        spread: '["finished","request permission"]',
        prompt: "$" + "{$item}",
        worktree: "shared",
      },
    });
    const dir = join(cwd, "workflows", id);
    const manifest = await Bun.file(join(dir, "run.json")).json();
    const [request] = (await requestsFor(id)).doc.requests;
    try {
      let finished = false;
      for (let i = 0; i < 200 && !finished; i++) {
        const events = await readFile(join(dir, "events.jsonl"), "utf8");
        finished = events
          .split("\n")
          .some((l) => l.includes('"step_finished"') && l.includes('"fan[0]"'));
        if (!finished) await Bun.sleep(20);
      }
      expect(finished).toBe(true);
      expect(manifest.cwd).toBe(cwd);
      expect(manifest.dispatcher).toBe(id);
      const journal = async () =>
        (await readFile(join(dir, "events.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
      const finishedTurns = (events: Awaited<ReturnType<typeof journal>>) =>
        events.filter(
          (e) =>
            e.path === "fan[0]" &&
            ["dispatch_started", "dispatch_finished"].includes(e.type),
        );
      const before = finishedTurns(await journal());
      expect(before.map((e) => e.type)).toEqual([
        "dispatch_started",
        "dispatch_finished",
      ]);
      expect(before[1].data.sessionId).toBeTruthy();
      expect(before[1].data.requestId).toBe(before[0].data.requestId);
      process.kill(manifest.owner.pid, "SIGKILL");
      const refused = await clientResult(
        workflowClient(["workflow", "continue", id]),
      );
      expect(refused.code).toBe(1);
      expect(refused.err).toContain(request.sessionId);
      expect((await Bun.file(join(dir, "run.json")).json()).epoch).toBe(1);
      expect(
        (await clientResult(workflowClient(answerArgs(id, request)))).code,
      ).toBe(0);
      await localCommand(
        "sessions",
        "wait",
        request.sessionId,
        "--exact",
        "--dispatcher",
        id,
      );
      const resumed = await clientResult(
        workflowClient(["workflow", "continue", id]),
      );
      expect(resumed.code, resumed.err).toBe(0);
      expect(resumed.doc.totals.dispatches).toBe(2);
      const after = await journal();
      expect(finishedTurns(after)).toEqual(before);
      expect(after.at(-1)).toMatchObject({ epoch: 2, type: "run_finished" });
      expect(
        (await readFile(join(cwd, "decisions"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([{ outcome: { outcome: "selected", optionId: "edit" } }]);
      expect(resumed.doc.output.fan.ok).toHaveLength(2);
      expect(
        (await Bun.file(join(cwd, "trace")).text()).trim().split("\n"),
      ).toHaveLength(2);
    } finally {
      await clientResult(
        workflowClient([
          "sessions",
          "stop",
          request.sessionId,
          "--dispatcher",
          id,
        ]),
      );
      await clientResult(workflowClient(["workflow", "stop", id]));
    }
  },
);

test.skipIf(process.platform !== "linux").each(["terminal", "dead"])(
  "interrupted after all values (%s) finishes without dispatch and repairs a missing result in the same epoch",
  async (mode) => {
    await installPeer();
    const id = await failedAttemptFixture(null, 3, "interrupted");
    const dir = join(cwd, "workflows", id);
    const journal = join(dir, "events.jsonl");
    const events = (await readFile(journal, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const finished = events.find(
      (e) => e.type === "step_finished" && e.path === "work",
    );
    Object.assign(finished.data, { status: "completed", value: 42 });
    const stateFile = join(dir, "run.json");
    const m = await Bun.file(stateFile).json();
    if (mode === "dead") {
      events.pop();
      const identity = m.owner.identity;
      m.owner.identity = null;
      await writeFile(stateFile, JSON.stringify(m));
      expect((await continueCli(id)).err).toContain("unknown");
      m.owner.identity = identity.replace(/:\d+$/, ":0");
      await writeFile(stateFile, JSON.stringify(m));
    }
    await writeFile(
      journal,
      `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    const first = await continueCli(id);
    expect(first.code, first.err).toBe(0);
    expect(first.result.output).toBe("journal only");
    expect(first.result.totals.dispatches).toBe(1);
    const before = await readFile(journal, "utf8");
    await rm(join(dir, "result-2.json"));
    expect((await continueCli(id)).result).toEqual(first.result);
    expect(await readFile(journal, "utf8")).toBe(before);
    expect(await Bun.file(join(cwd, "trace")).exists()).toBe(false);
  },
);

test.skipIf(process.platform !== "linux")(
  "workflow prune rechecks a terminal candidate after a racing resume publishes its new epoch",
  async () => {
    const id = await detachedPeer({
      work: { agent: "claude", prompt: "unfinished element" },
    });
    expect(
      (await clientResult(workflowClient(["workflow", "wait", id]))).doc.status,
    ).toBe("failed");
    const ready = join(cwd, "selected.ready");
    const prune = Bun.spawn(
      [
        node,
        "--require",
        resolve(import.meta.dir, "fixtures/worktree-barrier.cjs"),
        resolve(import.meta.dir, "../src/cli.ts"),
        "sessions",
        "prune",
        "--max-bytes",
        "0",
        "--all",
        "--apply",
      ],
      {
        cwd,
        env: {
          ...process.env,
          ...noCaller,
          HOME: cwd,
          LOSOFT_TAUBE_HOME: cwd,
          TAUBE_TEST_TREE_PHASE: "selected",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      for (
        let i = 0;
        i < 200 && !(await Bun.file(ready).exists()) && prune.exitCode === null;
        i++
      )
        await Bun.sleep(20);
      expect(await Bun.file(ready).exists()).toBe(true);
      const continued = await clientResult(
        workflowClient(["workflow", "continue", id]),
      );
      expect(continued.code, continued.err).toBe(0);
      await writeFile(`${ready}.go`, "");
      const result = await clientResult(prune);
      expect(result.code, result.err).toBe(0);
      expect(result.doc.deletedRunIds ?? []).toEqual([]);
      expect(
        (await Bun.file(join(cwd, "workflows", id, "run.json")).json()).epoch,
      ).toBe(2);
    } finally {
      await writeFile(`${ready}.go`, "");
      await prune.exited;
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "CLI distinguishes invalid and expired step deadlines",
  async () => {
    const step = { agent: "claude", prompt: "hold", timeout: 0 };
    const invalid = await readResult(await fixtureRun({ work: step }));
    expect(invalid.code).toBe(2);
    expect(invalid.result).toMatchObject({
      status: "invalid",
      runId: null,
      totals: { dispatches: 0 },
    });
    expect(invalid.result.problems).toContainEqual(
      expect.objectContaining({ path: "steps.work.timeout" }),
    );
    expect(await Bun.file(join(cwd, "pids")).exists()).toBe(false);
    const child = await fixtureRun(
      { work: { ...step, timeout: 3 } },
      { runTimeout: 20 },
    );
    const [row] = await peerPids();
    const { code, result } = await readResult(child);
    expect(code).toBe(1);
    expect(result).toMatchObject({
      status: "failed",
      output: null,
      totals: { dispatches: 1 },
      steps: [{ path: "work", status: "failed" }],
    });
    expect(result.error).toContain("step timeout");
    await expectStopped(row, result.runId);
  },
);
test.each([500000, 530000])(
  "default output accounts for the joined values of size %i",
  async (size) => {
    const transform = `$pad("a",${size})`;
    const { code, result } = await readResult(
      await fixtureRun({ left: { transform }, right: { transform } }),
    );
    expect(result.steps.map((s: { status: string }) => s.status)).toEqual([
      "completed",
      "completed",
    ]);
    const events = (
      await readFile(join(result.journal, "events.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const ok = size === 500000;
    expect(code).toBe(ok ? 0 : 1);
    expect(events.some((e) => e.type === "run_output")).toBe(ok);
    if (ok) expect(result.output.right).toHaveLength(size);
    else {
      expect(result.error).toContain("serialized bytes");
      expect(result.output).toBeNull();
      expect(Object.hasOwn(result, "output")).toBe(true);
    }
  },
);
test.each(["$inputs.missing[false]", '$number("not numeric")'])(
  "identifies the failing second placeholder",
  async (expression) => {
    const p = await program(
      {
        a: {
          agent: "fixture",
          prompt: `private-prefix \${1} \${${expression}}`,
        },
      },
      { inputs: { missing: { type: "string", default: "value" } } },
    );
    const r = await runWorkflow(p, { cwd, edits: false, stub: {} });
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/placeholder 2/i);
    expect(r.error).not.toContain("private-prefix");
    expect(r.error).not.toContain("not numeric");
    expect(r.error).toContain(
      expression.startsWith("$number") ? "evaluation failed" : "empty result",
    );
  },
);
test("malformed stub reports its filename and JSON position", async () => {
  await writeFile(join(cwd, "capture.cjs"), "");
  await writeFile(join(cwd, "replies.json"), "{]");
  const { code, result } = await cli(
    ["-", "--stub", "replies.json"],
    JSON.stringify({ version: 1, steps: { a: { transform: "1" } } }),
  );
  expect(code).toBe(2);
  expect(result.problems[0].message).toContain("replies.json");
  expect(result.problems[0].message).toContain("position");
});

test.skipIf(process.platform !== "linux")(
  "open journal append failure drains the admitted dispatch",
  async () => {
    await installPeer();
    await writeFile(
      join(cwd, "capture.cjs"),
      `require(${JSON.stringify(resolve(import.meta.dir, "fixtures/journal-fault-loader.cjs"))})`,
    );
    const child = startCli(
      ["-"],
      JSON.stringify({
        version: 1,
        limits: { concurrency: 2, runTimeout: 20 },
        steps: {
          fan: {
            agent: "claude",
            spread: '["hold","second"]',
            prompt: "$" + "{$item}",
          },
        },
      }),
    );
    const watchdog = setTimeout(() => child.kill("SIGTERM"), scaled(23000));
    try {
      const { code, result } = await readResult(child);
      expect(code).toBe(1);
      expect(result).toMatchObject({ status: "failed", output: null });
      expect(result.error).toContain("EIO: fixture journal append");
      const rows = await peerPids();
      expect(rows).toHaveLength(1);
      await expectStopped(rows[0], result.runId);
      const events = (
        await readFile(join(result.journal, "events.jsonl"), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        events.filter((e) => e.type === "dispatch_started").map((e) => e.path),
      ).toEqual(["fan[0]"]);
      expect(
        events.some((e) => ["run_output", "run_finished"].includes(e.type)),
      ).toBe(false);
    } finally {
      clearTimeout(watchdog);
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
    }
  },
);

test("dynamic agent needs a target declared by the outer workflow", async () => {
  const p = await program({
    child: { workflow: JSON.stringify({ steps: { ask: fixtureStep } }) },
  });
  const result = await runWorkflow(p, { cwd, edits: false, stub: {} });
  expect(result.error).toContain("declared by the outer workflow");
  expect(result.totals.dispatches).toBe(0);
});
test("rejects a transform ID supplied as a stub reply", async () => {
  await writeFile(join(cwd, "capture.cjs"), "");
  await writeFile(join(cwd, "replies.json"), '{"value":"unused"}');
  const r = await cli(
    ["-", "--stub", "replies.json"],
    JSON.stringify({ version: 1, steps: { value: { transform: "1" } } }),
  );
  expect(r.code).toBe(2);
  expect(r.result.problems[0].message).toContain("value");
});

test.each([
  ["$omitted", "empty result; skipped: omitted."],
  [
    '$error("Empty placeholder result; skipped: private-value.")',
    "evaluation failed.",
  ],
])(
  "reports only validated skipped names at the placeholder boundary",
  async (expr, detail) => {
    const p = await program({
      omitted: { when: "false", transform: "1" },
      unrelated: { when: "false", transform: "2" },
      ask: { agent: "fixture", prompt: `private-prefix \${1} \${${expr}}` },
    });
    const result = await runWorkflow(p, { cwd, edits: false, stub: {} });
    expect(result.status).toBe("failed");
    expect(result.error).toBe(`ask: Placeholder 2: ${detail}`);
  },
);

test("read-only workflow wait follows a live writer and verifies the published result", async () => {
  const id = await detachedPeer({ ask: askingStep });
  const preload = join(cwd, "read-only.cjs");
  await writeFile(
    preload,
    `
    const fs = require("node:fs/promises");
    const link = fs.link;
    fs.link = async (path,...args) => {
      if (path.endsWith("writer.lock")) {
        await fs.writeFile("observed-link", "");
        throw Object.assign(Error("read-only store"),{code:"EROFS"});
      }
      return link(path,...args);
    };
    require("node:module").syncBuiltinESMExports();
  `,
  );
  const observe = () =>
    workflowClient(["workflow", "wait", id], undefined, undefined, preload);
  const [request] = (await requestsFor(id)).doc.requests;
  const observer = observe();
  try {
    for (
      let i = 0;
      i < 100 && !(await Bun.file(join(cwd, "observed-link")).exists());
      i++
    )
      await Bun.sleep(25);
    expect(await Bun.file(join(cwd, "observed-link")).exists()).toBe(true);
    expect(observer.exitCode).toBeNull();
    expect((await requestsFor(id)).doc.requests[0].requestId).toBe(
      request.requestId,
    );
    expect(
      (await clientResult(workflowClient(answerArgs(id, request)))).code,
    ).toBe(0);
    const result = await clientResult(observer);
    expect(result.code, JSON.stringify(result.doc)).toBe(0);
    expect(result.doc.status).toBe("completed");
    expect((await clientResult(observe())).doc).toEqual(result.doc);
    await rm(join(cwd, "workflows", id, "result-1.json"));
    const failed = await clientResult(observe());
    expect(failed.code).toBe(1);
    expect(failed.doc).toMatchObject({
      runId: id,
      errorCode: "observation_failed",
    });
    expect(failed.doc.status).toBeUndefined();
    expect(failed.doc.error).toContain("write access");
  } finally {
    observer.kill();
    await clientResult(workflowClient(["workflow", "stop", id]));
  }
});

test("workflow wait explains a read-only denial even in caller mode", async () => {
  const id = await detachedPeer({ review: { ...askingStep, readOnly: true } });
  const result = await clientResult(workflowClient(["workflow", "wait", id]));
  expect(result.code).toBe(1);
  expect(result.doc).toMatchObject({
    status: "failed",
    failure: { code: "permission_required" },
  });
  expect(result.doc.error).toContain("review is a read-only workflow step");
  expect(result.doc.error).toContain("caller cannot grant");
  expect(result.doc.error).toContain("step input");
  expect(result.doc.error).not.toContain("--permission-mode caller");
  expect((await requestsFor(id)).doc.requests).toEqual([]);
});

test("two caller waits distinguish a missing permission channel from no requests and reconnect", async () => {
  const first = await detachedPeer({ left: askingStep });
  const firstWait = requestsFor(first);
  const second = await detachedPeer({ right: askingStep });
  const ids = [first, second];
  try {
    const [a, b] = await Promise.all([firstWait, requestsFor(second)]);
    const [left] = a.doc.requests;
    const [right] = b.doc.requests;
    expect(left).toMatchObject({
      runId: first,
      step: "left",
      expiresAt: expect.any(String),
    });
    expect(right).toMatchObject({ runId: second, step: "right" });
    expect(left.requestId).not.toBe(right.requestId);
    const list = ["workflow", "permissions", first, "--wait"];
    const dir = join(cwd, "permissions");
    await rename(dir, `${dir}-hidden`);
    try {
      const lost = await clientResult(workflowClient(list));
      expect(lost.code).toBe(1);
      expect(lost.doc).toMatchObject({
        errorCode: "permission_channel_unavailable",
        step: "left",
        sessionId: left.sessionId,
      });
      const other = await clientResult(workflowClient(list, "other"));
      expect(other.code).not.toBe(0);
      expect(JSON.stringify(other.doc)).not.toContain(left.requestId);
      expect(other.doc.errorCode).toBeUndefined();
    } finally {
      await rename(`${dir}-hidden`, dir);
    }
    expect((await requestsFor(first)).doc.requests).toEqual([left]);
    expect(
      (await clientResult(workflowClient(answerArgs(second, left)))).code,
    ).not.toBe(0);
    expect(
      (await clientResult(workflowClient(answerArgs(first, left)))).code,
    ).toBe(0);
    expect((await requestsFor(second)).doc.requests).toEqual([right]);
    expect(
      (await clientResult(workflowClient(answerArgs(second, right)))).code,
    ).toBe(0);
    for (const id of ids) {
      expect(
        (await clientResult(workflowClient(["workflow", "wait", id]))).code,
      ).toBe(0);
      expect((await requestsFor(id)).doc.requests).toEqual([]);
    }
  } finally {
    for (const id of ids)
      await clientResult(workflowClient(["workflow", "stop", id]));
  }
});

test("workflow permissions reveal bounded full commands only to the caller while pending", async () => {
  const prefix = `git add ${"synthetic.ts ".repeat(80)}`;
  const commands = [
    `${prefix}first.ts`,
    `${prefix}second.ts`,
    `${prefix.repeat(3)}final.ts`,
  ];
  const previews = [];
  for (const prompt of commands) {
    const id = await detachedPeer({ stage: { ...askingStep, prompt } });
    try {
      const [preview] = (await requestsFor(id)).doc.requests;
      previews.push(preview.description);
      expect(preview.action).toBeUndefined();
      const args = ["workflow", "permissions", id, "--include-action"];
      const other = await clientResult(workflowClient(args, "other"));
      expect(other.code).not.toBe(0);
      expect(JSON.stringify(other.doc)).not.toContain("synthetic.ts");
      const [request] = (await clientResult(workflowClient(args))).doc.requests;
      expect(request.requestId).toBe(preview.requestId);
      if (prompt.length < 2000) {
        expect(request.inspection).toBe("complete");
        expect(request.action.command).toBe(prompt);
      } else {
        expect(request.inspection).toBe("unavailable");
        expect(request.action.truncated).toBe(true);
        expect(request.hint).toContain("shorter");
      }
      expect(
        (await clientResult(workflowClient(answerArgs(id, request, "reject"))))
          .code,
      ).toBe(0);
      await clientResult(workflowClient(["workflow", "wait", id]));
      expect((await clientResult(workflowClient(args))).doc.requests).toEqual(
        [],
      );
    } finally {
      await clientResult(workflowClient(["workflow", "stop", id]));
    }
  }
  expect(previews[0]).toBe(previews[1]);
});

test(
  "detached decisions survive interruption of the waiter and remain separate from permissions",
  async () => {
    await installPeer();
    await writeFile(join(cwd, "capture.cjs"), "");
    const { result } = await cli(
      ["-", "--detach", "--permission-mode", "caller"],
      JSON.stringify({
        version: 1,
        steps: { publish: askingStep },
        output: JSON.stringify({
          status: "needs_decision",
          decision: { step: "publish", question: "Which release?" },
        }),
      }),
    );
    const id = result.runId;
    const args = ["workflow", "decision", id, "--wait"];
    const first = workflowClient(args);
    try {
      const pending = await requestsFor(id);
      const request = pending.doc.requests[0];
      expect(request.step).toBe("publish");
      first.kill();
      await first.exited;
      const receiving = clientResult(workflowClient(args));
      const other = await detachedPeer({
        normal: { agent: "claude", prompt: "start" },
      });
      const normal = clientResult(
        workflowClient(["workflow", "decision", other, "--wait"]),
      );
      expect(
        (await clientResult(workflowClient(answerArgs(id, request)))).code,
      ).toBe(0);
      const delivered = await receiving;
      expect(delivered.doc, delivered.err).toMatchObject({
        runId: id,
        status: "completed",
        decision: { step: "publish", question: "Which release?" },
      });
      expect((await normal).doc).toMatchObject({
        runId: other,
        decision: null,
      });
      expect((await clientResult(workflowClient(args))).doc).toEqual(
        delivered.doc,
      );
      const ack = [
        "workflow",
        "decision",
        id,
        "--ack",
        delivered.doc.decision.id,
      ];
      for (const cmd of [args, ack]) {
        const denied = await clientResult(workflowClient(cmd, "outsider"));
        expect(denied.code).not.toBe(0);
        expect(JSON.stringify(denied.doc)).not.toContain("Which release?");
      }
      const results = await Promise.all(
        [1, 2].map(() => clientResult(workflowClient(ack))),
      );
      expect(results.map((r) => r.doc.acknowledged).sort()).toEqual([
        false,
        true,
      ]);
      expect(
        (await clientResult(workflowClient(args))).doc.decision,
      ).toBeNull();
      expect(
        (await clientResult(workflowClient(["workflow", "wait", id]))).doc
          .output.status,
      ).toBe("needs_decision");
    } finally {
      first.kill();
      await clientResult(workflowClient(["workflow", "stop", id]));
    }
  },
  scaled(60000),
);
