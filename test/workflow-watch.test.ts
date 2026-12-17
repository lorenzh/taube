import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  contractVersion,
  type WorkflowEventData,
  type WorkflowStreamLine,
  workflowStreamVersion,
} from "../src/contract.ts";
import { workflowRead } from "../src/workflow-commands.ts";
import {
  createRun,
  internalRecordKinds,
  replay,
  runDirectory,
  type WorkflowJournal,
} from "../src/workflow-journal.ts";
import { RunProjection } from "../src/workflow-projection.ts";
import { publicEvent } from "../src/workflow-public-event.ts";
import { projection } from "../src/workflow-result.ts";
import { runWorkflow } from "../src/workflow-run.ts";
import { validateWorkflow } from "../src/workflow-validate.ts";
import { watchDetail, watchList } from "../src/workflow-watch.ts";
import { noCaller } from "./fixtures/caller-env.ts";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";
import { installWorkflowAdapter } from "./fixtures/workflow-adapter.ts";

useCliTestTimeout();

let home: string, old: string | undefined, id: string;
const launch = {
  workflow: {
    steps: {
      outer: { workflow: "{}" },
      pending: { transform: "$outer", when: "true" },
    },
  },
  inputs: { sample: "RAW_INPUT" },
  cwd: ".",
  settings: { stub: true },
  limits: {},
  ownerDispatcher: "shared",
  caller: {
    host: "fixture",
    conversationId: "one",
    source: "provided" as const,
  },
};
const end = {
  status: "completed",
  totals: { dispatches: 1, retries: 0, schemaRetries: 0, ms: 42 },
};
beforeEach(async () => {
  old = process.env.LOSOFT_TAUBE_HOME;
  home = await mkdtemp(join(tmpdir(), "wf-watch-"));
  process.env.LOSOFT_TAUBE_HOME = home;
  id = `wf-${randomUUID()}`;
});
afterEach(async () => {
  if (old === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = old;
  await rm(home, { recursive: true, force: true });
});
function records(w: WorkflowJournal) {
  w.append("step_started", "outer", {});
  w.append("dispatch_started", "outer", {
    requestId: "d0001",
    target: "fixture",
    readOnly: true,
    prompt: "RAW_PROMPT",
    schemaType: "object",
    nested: { secret: "RAW_EXTRA" },
  });
  w.append("dispatch_finished", "outer", {
    harness: "fixture",
    status: "failed",
    failure: { code: "adapter_exited", details: "RAW_DETAIL" },
    error: "RAW_DIAG",
    reply: "RAW_REPLY",
    promptDelivered: false,
  });
  w.append("dispatch_finished", "outer", { harness: "fixture" });
  w.append("dispatch_finished", "outer", { harness: "second" });
  w.append("state_changed", "outer", { last: { text: "RAW_STATE" } });
  w.append("spread_element_started", "outer[0]", {
    index: 0,
    item: { secret: "RAW_ITEM" },
  });
  w.append("structure_checked", "outer", {
    steps: { child: { prompt: "RAW_PROMPT", agent: "fixture" } },
  });
  w.append("step_finished", "outer", {
    status: "completed",
    value: { nested: "RAW_VALUE" },
  });
  w.append("run_output", null, { output: "RAW_OUTPUT" });
  for (const kind of internalRecordKinds)
    w.append(kind, "outer", { secret: "RAW_UNMAPPED" });
  // @ts-expect-error Simulate a future writer whose event the reader cannot recognize.
  w.append("future_event", null, { unknown: "RAW_UNKNOWN" });
}
async function collect(stream: AsyncGenerator<WorkflowStreamLine>) {
  const lines = [];
  for await (const line of stream) lines.push(line);
  return lines;
}
test("every writer record kind has an explicit public projection", () => {
  const mapped = {
    run_started: {},
    run_continued: {},
    step_started: {},
    step_finished: {},
    dispatch_started: {},
    dispatch_finished: {},
    follow_up: {},
    retry: {},
    schema_retry: {},
    permission_pending: {},
    question_pending: {},
    round_started: {},
    round_finished: {},
    state_changed: {},
    structure_checked: {},
    spread_started: {},
    spread_element_started: {},
    spread_element_finished: {},
    spread_joined: {},
    limit_reached: {},
    run_output: {},
    run_finished: {},
    worktree_bound: {},
    run_worktree: {},
  } satisfies Record<Exclude<keyof WorkflowEventData, "opaque">, object>;
  const context = { inputs: {}, nodes: [], worktree: null };
  for (const type of [...Object.keys(mapped), ...internalRecordKinds]) {
    const event = publicEvent(
      {
        v: 1,
        runId: id,
        epoch: 1,
        seq: 1,
        at: new Date(0).toISOString(),
        path: null,
        type,
        data: { sentinel: "RAW_PRIVATE" },
      },
      context,
    );
    if (Object.hasOwn(mapped, type)) expect(type).toBe(event.type);
    else
      expect(event).toMatchObject({
        type: "opaque",
        data: { sourceType: type },
      });
    expect(JSON.stringify(event)).not.toContain("RAW_PRIVATE");
  }
});

test("a deferred focused message reports its recorded prompt size", () => {
  const context = { inputs: {}, nodes: [], worktree: null };
  const started = (data: object) =>
    publicEvent(
      {
        v: 1,
        runId: id,
        epoch: 1,
        seq: 1,
        at: new Date(0).toISOString(),
        path: "outer",
        type: "dispatch_started",
        data: { requestId: "d0001", target: "fixture", ...data },
      },
      context,
    );
  // A step that renders before dispatch records the size, not the prompt.
  expect(started({ promptBytes: 12 })?.data).toMatchObject({ promptBytes: 12 });
  // A focused message is chosen after the event, so no size is known.
  expect(started({ promptBytes: null })?.data).toMatchObject({
    promptBytes: null,
  });
});

test("unknown historical budgets are omitted", async () => {
  await createRun(id, launch, async (w) => w.append("run_finished", null, end));
  const path = join(runDirectory(id), "run.json");
  const m = JSON.parse(await readFile(path, "utf8"));
  delete m.limits;
  await writeFile(path, JSON.stringify(m));
  const [snapshot] = await collect(watchList("shared", true));
  if (snapshot.type !== "snapshot") throw Error("Expected list snapshot.");
  for (const key of ["maxDispatches", "runTimeout", "concurrency"])
    expect(snapshot.runs[0]).not.toHaveProperty(key);
});

test("a fresh home yields an empty snapshot without a warning", async () => {
  expect(await collect(watchList("shared", true))).toEqual([
    { version: 1, type: "snapshot", runs: [] },
  ]);
});

test.each([
  [undefined, { maxDispatches: 50, runTimeout: 7200, concurrency: 4 }],
  [
    { maxDispatches: 7, runTimeout: 23, concurrency: 2 },
    { maxDispatches: 7, runTimeout: 23, concurrency: 2 },
  ],
])(
  "watch reports resolved limits from a CLI launch with %j overrides",
  async (limits, expected) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        resolve(import.meta.dir, "../src/cli.ts"),
        "workflow",
        "run",
        "-",
        "--cwd",
        home,
        "--caller-harness",
        "fixture-host",
        "--caller-session-id",
        "watch-limits-test",
      ],
      {
        env: { ...process.env, ...noCaller, TAUBE_DISPATCHER: "shared" },
        stdin: new Blob([
          JSON.stringify({
            version: 1,
            limits,
            steps: { value: { transform: "42" } },
          }),
        ]),
      },
    );
    expect(
      child.exitCode,
      child.stderr.toString() || child.stdout.toString(),
    ).toBe(0);
    const { runId } = JSON.parse(child.stdout.toString());
    const [snapshot] = await collect(watchList("shared", true));
    const detail = await collect(watchDetail(runId, "shared", true));
    const expectedRun = {
      runId,
      summaryVersion: 1,
      ...expected,
      cwd: home,
      status: "completed",
    };
    expect(snapshot).toMatchObject({ type: "snapshot", runs: [expectedRun] });
    expect(detail[1]).toMatchObject({ type: "run", run: expectedRun });
    expect(detail.at(-2)).toEqual(detail[1]);
  },
);

test("the workflow validator rejects zero and fractional public budgets", async () => {
  for (const key of ["maxDispatches", "runTimeout", "concurrency"]) {
    for (const value of [0, 1.5]) {
      const { result } = await validateWorkflow(
        JSON.stringify({
          version: 1,
          limits: { [key]: value },
          steps: { value: { transform: "42" } },
        }),
        home,
      );
      expect(result.ok).toBe(false);
      expect(result.problems.map(({ path }) => path)).toContain(
        `limits.${key}`,
      );
    }
  }
});

test("a reconnect builds a fresh checked tree and journal watermark; public replay and live events use the same allowlists", async () => {
  const limits = { maxDispatches: 7, runTimeout: 23, concurrency: 2 };
  await createRun(id, { ...launch, cwd: home, limits }, async (w) => {
    const live = watchDetail(id, "shared", false, 1);
    const initial = (await live.next()).value;
    expect(initial).toMatchObject({
      type: "tree",
      throughSeq: 1,
      nodes: [{ status: "pending" }, { reads: ["outer"] }],
    });
    const initialSummary = (await live.next()).value;
    const running = {
      status: "running",
      journalEpoch: 1,
      summaryVersion: 1,
      ...limits,
      cwd: home,
      observedHarnesses: [],
    };
    expect(initialSummary).toMatchObject({ type: "run", run: running });
    const [snapshot] = await collect(watchList("shared", true));
    expect(snapshot).toMatchObject({ type: "snapshot", runs: [running] });
    records(w);
    w.append("run_finished", null, end);
    const journal = replay(id).events;
    const watermark = journal.at(-1)?.seq;
    const liveLines = [initialSummary, ...(await collect(live))];
    const [tree, reopened, ...replayed] = await collect(
      watchDetail(id, "shared"),
    );
    expect(tree).toMatchObject({ type: "tree", throughSeq: watermark });
    if (tree?.type !== "tree") throw Error("missing tree");
    expect(tree.nodes[0].children).toContainEqual(
      expect.objectContaining({
        path: "outer/child",
        status: "pending",
        parent: "outer",
      }),
    );
    const publicEvents = (lines: typeof liveLines) =>
      lines.flatMap((line) => (line?.type === "event" ? [line.event] : []));
    const historicalEvents = publicEvents(replayed);
    expect(historicalEvents).toEqual(publicEvents(liveLines));
    expect(historicalEvents.map((e) => e.seq)).toEqual(
      journal.map((e) => e.seq),
    );
    const finished = {
      ...running,
      status: "completed",
      observedHarnesses: ["fixture", "second"],
      totals: end.totals,
    };
    const terminal = replayed.at(-2);
    if (terminal?.type !== "run") throw Error("missing terminal summary");
    expect(terminal.run).toMatchObject(finished);
    expect(reopened).toEqual(terminal);
    expect(liveLines.at(-2)).toEqual(terminal);
    const [historyList] = await collect(watchList(null, true));
    expect(historyList).toMatchObject({ type: "snapshot", runs: [finished] });
    expect(replayed.at(-1)).toEqual({
      version: 1,
      type: "end",
      runId: id,
      status: "completed",
    });
    expect(replayed).toContainEqual(
      expect.objectContaining({
        type: "event",
        event: expect.objectContaining({
          type: "run_started",
          data: { inputs: [{ name: "sample", type: "string" }] },
        }),
      }),
    );
    expect(replayed).toContainEqual(
      expect.objectContaining({
        type: "event",
        event: expect.objectContaining({
          type: "dispatch_finished",
          data: expect.objectContaining({
            failure: "adapter_exited",
            promptDelivered: false,
            reply: { type: "string", bytes: 11 },
          }),
        }),
      }),
    );
    for (const batch of [liveLines, replayed, [tree, reopened, historyList]])
      expect(JSON.stringify(batch)).not.toContain("RAW_");
    const opaque = historicalEvents.filter((e) => e.type === "opaque");
    expect(opaque.map((e) => e.data)).toEqual([
      { sourceType: "execution" },
      { sourceType: "prompt_selected" },
      { sourceType: "request_reserved" },
      { sourceType: "spread_snapshot" },
      { sourceType: "worktree_planned" },
      { sourceType: "worktree_claimed" },
      { sourceType: "future_event" },
    ]);
    return true;
  });
});
test("list tracks updates and directory removal, scoped by launching dispatcher", async () => {
  const stream = watchList("shared", false, 1);
  expect((await stream.next()).value).toEqual({
    type: "snapshot",
    version: 1,
    runs: [],
  });
  await createRun(id, launch, async (w) => {
    return w.append("run_finished", null, end);
  });
  const row = (await stream.next()).value;
  expect(row).toMatchObject({
    type: "run",
    run: {
      runId: id,
      ownerDispatcher: "shared",
      dispatcher: id,
      caller: launch.caller,
      worktree: null,
      current: null,
      stub: true,
      totals: end.totals,
    },
  });
  const [snapshot] = await collect(watchList("shared", true));
  const [status] = (await workflowRead("status", [
    "--dispatcher",
    "shared",
  ])) as { runId: string; status: string; totals: unknown }[];
  expect(snapshot).toMatchObject({
    type: "snapshot",
    runs: [
      { runId: status.runId, status: status.status, totals: status.totals },
    ],
  });
  await rm(runDirectory(id), { recursive: true });
  expect((await stream.next()).value).toEqual({
    type: "removed",
    runId: id,
    version: 1,
  });
  await stream.return(undefined);
});

test("a missing manifest retains the admitted summary until scope revocation", async () => {
  await createRun(id, launch, async (w) => w.append("run_finished", null, end));
  const stream = watchList("shared", false, 1);
  const marker = `wf-${randomUUID()}`;
  try {
    expect((await stream.next()).value).toMatchObject({
      type: "snapshot",
      runs: [{ runId: id, summaryVersion: 1 }],
    });
    const path = join(runDirectory(id), "run.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    await rm(path);
    await createRun(marker, launch, async (w) =>
      w.append("run_finished", null, end),
    );
    expect((await stream.next()).value).toMatchObject({
      type: "run",
      run: { runId: marker },
    });
    await writeFile(
      path,
      JSON.stringify({ ...manifest, ownerDispatcher: "another-owner" }),
    );
    expect((await stream.next()).value).toEqual({
      version: 1,
      type: "removed",
      runId: id,
    });
    const snapshot = await collect(watchList("shared", true));
    expect(snapshot).toHaveLength(1);
    expect(JSON.stringify(snapshot)).not.toContain(id);
  } finally {
    await stream.return(undefined);
  }
});

test("a failed projection application retries the whole append without losing or duplicating events", async () => {
  await createRun(id, launch, async (w) => {
    const stream = watchDetail(id, "shared", false, 1);
    expect((await stream.next()).value).toMatchObject({
      type: "tree",
      throughSeq: 1,
    });
    await stream.next();
    expect((await stream.next()).value).toMatchObject({
      type: "event",
      event: { seq: 1 },
    });
    for (let n = 0; n < 256; n++)
      w.append("dispatch_finished", "outer", { harness: `worker-${n % 3}` });
    w.append("run_finished", null, end);
    const apply = RunProjection.prototype.apply;
    let injected = false;
    const fault = spyOn(RunProjection.prototype, "apply").mockImplementation(
      async function (this: RunProjection, record) {
        const result = await apply.call(this, record);
        if (!injected && record.seq === 130) {
          injected = true;
          throw Error("synthetic application failure");
        }
        return result;
      },
    );
    try {
      const lines = await collect(stream);
      expect(injected).toBe(true);
      expect(
        lines.flatMap((line) =>
          line.type === "event" ? [line.event.seq] : [],
        ),
      ).toEqual(Array.from({ length: 257 }, (_, i) => i + 2));
      expect(lines.at(-2)).toMatchObject({
        type: "run",
        run: {
          summaryVersion: 1,
          observedHarnesses: ["worker-0", "worker-1", "worker-2"],
        },
      });
      expect(lines.at(-1)).toMatchObject({ type: "end", status: "completed" });
    } finally {
      fault.mockRestore();
      await stream.return(undefined);
    }
    return true;
  });
});

test("six failed observations warn once and unchanged recovery closes the same episode", async () => {
  await createRun(id, launch, async (w) => w.append("run_finished", null, end));
  const stream = watchList("shared", false, 1);
  const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await stream.next();
    const path = join(runDirectory(id), "run.json");
    const manifest = await readFile(path);
    await rm(path);
    for (let i = 0; i < 8; i++) {
      const marker = `wf-${randomUUID()}`;
      if (i === 7) await writeFile(path, manifest);
      await createRun(marker, launch, async (w) =>
        w.append("run_finished", null, end),
      );
      expect((await stream.next()).value).toMatchObject({
        type: "run",
        run: { runId: marker },
      });
      const diagnostics = stderr.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("taube.workflow.v1 "));
      expect(diagnostics).toHaveLength(i < 5 ? 0 : i === 7 ? 2 : 1);
    }
    const records = stderr.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("taube.workflow.v1 "))
      .map((line) => JSON.parse(line.slice("taube.workflow.v1 ".length)));
    expect(records[0]).toMatchObject({ mode: "list", event: "delayed" });
    expect(records[0].episode).toBeGreaterThan(0);
    expect(records[1]).toEqual({
      mode: "list",
      event: "recovered",
      episode: records[0].episode,
    });
  } finally {
    stderr.mockRestore();
    await stream.return(undefined);
  }
});
test("checked spread elements belong to their concrete workflow invocation", async () => {
  const dynamic = { workflow: "{}" };
  const workflow = {
    steps: {
      make: dynamic,
      loop: {
        repeat: { max: 2 },
        steps: { generate: dynamic, sibling: dynamic },
      },
    },
  };
  const invocations = [
    "make",
    "loop#1.generate",
    "loop#1.sibling",
    "loop#2.generate",
  ];
  await createRun(id, { ...launch, workflow }, async (writer) => {
    for (const [index, path] of invocations.entries()) {
      writer.append("structure_checked", path, {
        steps: {
          fan: {
            agent: "fixture",
            prompt: "x",
            spread: "[1,2,3,4]",
            minOk: index + 1,
          },
        },
      });
      const element = `${path}/fan[${index}]`;
      writer.append("step_started", element, {});
      writer.append("step_finished", element, {
        status: "completed",
        value: index,
      });
    }
    return writer.append("run_finished", null, end);
  });
  const [tree] = await collect(watchDetail(id, "shared"));
  if (tree?.type !== "tree") throw Error("missing tree");
  const [control, loop] = tree.nodes;
  for (const [index, path] of invocations.entries()) {
    const invocation =
      path === "make"
        ? control
        : loop.children.find((node) => node.path === path);
    const fan = `${path}/fan`;
    expect(invocation?.children).toMatchObject([
      {
        path: fan,
        parent: path,
        kind: "spread",
        minOk: index + 1,
        children: [
          {
            path: `${fan}[${index}]`,
            parent: fan,
            staticPath: fan,
            kind: "agent",
            status: "completed",
            minOk: index + 1,
          },
        ],
      },
    ]);
  }
  for (const path of ["loop.generate", "loop.sibling"]) {
    expect(loop.children.find((node) => node.path === path)).toMatchObject({
      status: "pending",
      children: [],
    });
  }
});
test("CLI selects the launching dispatcher across callers, refuses mixed flags and excludes other dispatchers from detail", async () => {
  for (const [ownerDispatcher, conversationId] of [
    ["shared", "one"],
    ["shared", "two"],
    ["second", "one"],
  ]) {
    await createRun(
      `wf-${randomUUID()}`,
      {
        ...launch,
        ownerDispatcher,
        caller: { ...launch.caller, conversationId },
      },
      async (w) => {
        return w.append("run_finished", null, end);
      },
    );
  }
  const cli = (...args: string[]) =>
    Bun.spawnSync(
      [
        process.execPath,
        resolve(import.meta.dir, "../src/cli.ts"),
        "workflow",
        "watch",
        "--once",
        ...args,
      ],
      { env: { ...process.env, TAUBE_DISPATCHER: "shared" } },
    );
  const selected = JSON.parse(cli("--mine").stdout.toString());
  expect(selected.runs).toHaveLength(2);
  expect(JSON.parse(cli().stdout.toString())).toEqual(selected);
  expect(JSON.parse(cli("--all").stdout.toString()).runs).toHaveLength(3);
  expect(cli("--mine", "--all").exitCode).not.toBe(0);
  expect(
    cli("--dispatcher", "second", "--id", selected.runs[0].runId).exitCode,
  ).not.toBe(0);
  const selectedId = selected.runs[0].runId;
  expect(cli("--dispatcher", selectedId, "--id", selectedId).exitCode).not.toBe(
    0,
  );
  const allDetail = cli("--all", "--id", selectedId);
  expect(allDetail.exitCode).toBe(0);
  expect(JSON.parse(allDetail.stdout.toString().split("\n")[1])).toMatchObject({
    type: "run",
    run: {
      runId: selectedId,
      dispatcher: selectedId,
      ownerDispatcher: "shared",
    },
  });
  expect(
    JSON.parse(cli("--dispatcher", selectedId).stdout.toString()).runs,
  ).toEqual([]);
});
test.each(["maxItems", "maxDispatches"])(
  "live run reports loop and spread progress and a bounded %s diagnostic",
  async (limit) => {
    await createRun(id, launch, async (w) => {
      const stream = watchList("shared", false, 1);
      await stream.next();
      w.append("step_started", "loop", {});
      w.append("round_started", "loop", { round: 2, max: 3 });
      w.append("step_started", "loop#2.fan", {});
      w.append("spread_started", "loop#2.fan", { total: 4 });
      w.append("spread_element_finished", "loop#2.fan[0]", {
        done: 1,
        index: 0,
      });
      expect((await stream.next()).value).toMatchObject({
        type: "run",
        run: {
          current: {
            path: "loop#2.fan",
            round: { n: 2, max: 3 },
            spread: { done: 1, total: 4 },
          },
        },
      });
      w.append("limit_reached", null, {
        limit,
        path: "loop#2.fan",
      });
      w.append("run_finished", null, {
        ...end,
        status: "failed",
        error: "RAW_DIAG",
      });
      const terminal = (await stream.next()).value;
      expect(terminal).toMatchObject({
        type: "run",
        run: {
          current: null,
          limit,
          error: {
            path: "loop#2.fan",
            code: "limit_reached",
            message: "Workflow limit reached.",
          },
        },
      });
      expect(JSON.stringify(terminal)).not.toContain("RAW_DIAG");
      await stream.return(undefined);
      return true;
    });
  },
);
test("dead owner ends detail as interrupted; incompatible journal major versions fail", async () => {
  await createRun(id, launch, async () => true);
  const path = join(runDirectory(id), "run.json");
  const m = JSON.parse(await readFile(path, "utf8"));
  m.owner.pid = 2147483647;
  await writeFile(path, JSON.stringify(m));
  if (process.platform === "linux")
    expect((await collect(watchDetail(id, null, true))).at(-1)).toMatchObject({
      type: "end",
      status: "interrupted",
    });
  expect(contractVersion).toBe(1);
  expect(workflowStreamVersion).toBe(1);
  await appendFile(
    join(runDirectory(id), "events.jsonl"),
    `${JSON.stringify({ v: 2, runId: id, epoch: 1, seq: 2, at: new Date().toISOString(), path: null, type: "step_started", data: {} })}\n`,
  );
  await expect(collect(watchDetail(id, null, true))).rejects.toThrow(
    "Incompatible workflow journal version",
  );
});

async function unpublishedContinuation() {
  const directory = runDirectory(id);
  const manifestPath = join(directory, "run.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(
    manifestPath,
    JSON.stringify({
      ...manifest,
      owner: { ...manifest.owner, pid: 2147483647 },
    }),
  );
  const append = (seq: number, type: string, data: object) =>
    appendFile(
      join(directory, "events.jsonl"),
      `${JSON.stringify({
        v: 1,
        runId: id,
        epoch: 2,
        seq,
        at: new Date().toISOString(),
        path: null,
        type,
        data,
      })}\n`,
    );
  await append(3, "run_continued", {});
  return { append, manifestPath, manifest };
}

test("a continued epoch outpaces owner publication without ending the live detail", async () => {
  await createRun(id, launch, async (w) =>
    w.append("run_finished", null, {
      ...end,
      status: "failed",
      error: "RAW_TERMINAL",
    }),
  );
  const list = watchList("shared", false, 1);
  expect((await list.next()).value).toMatchObject({
    type: "snapshot",
    runs: [{ journalEpoch: 1, status: "failed" }],
  });
  const detail = watchDetail(id, "shared", false, 1);
  expect((await detail.next()).value).toMatchObject({
    type: "tree",
    throughSeq: 2,
  });
  const failed = (await detail.next()).value;
  expect(failed).toMatchObject({
    type: "run",
    run: { journalEpoch: 1, status: "failed" },
  });
  expect(JSON.stringify(failed)).not.toContain("RAW_TERMINAL");

  const { append, manifestPath, manifest } = await unpublishedContinuation();
  const oneShot = collect(watchList("shared", true));
  for (const seq of [1, 2])
    expect((await detail.next()).value).toMatchObject({
      type: "event",
      event: { seq },
    });
  const next = detail.next();
  expect(
    await Promise.race([next.then(() => "observed"), delay(125, "waiting")]),
  ).toBe("waiting");

  await writeFile(
    manifestPath,
    JSON.stringify({ ...manifest, epoch: 2, lastSeq: 3 }),
  );
  await append(4, "run_finished", end);
  expect(await oneShot).toMatchObject([
    { type: "snapshot", runs: [{ runId: id, journalEpoch: 2 }] },
  ]);
  expect((await next).value).toMatchObject({
    type: "event",
    event: { seq: 3, epoch: 2 },
  });
  const completed = {
    type: "run",
    run: { journalEpoch: 2, status: "completed" },
  };
  const [snapshot] = await collect(watchList("shared", true));
  expect(snapshot).toMatchObject({ type: "snapshot", runs: [completed.run] });
  expect((await list.next()).value).toMatchObject(completed);
  const tail = await collect(detail);
  expect(tail).toMatchObject([
    { type: "event", event: { seq: 4, epoch: 2 } },
    completed,
    { type: "end", status: "completed" },
  ]);
  await list.return(undefined);
});

test("unpublished ownership fails detail without inventing terminality and preserves an existing list row", async () => {
  await createRun(id, launch, async (w) =>
    w.append("run_finished", null, { ...end, status: "failed" }),
  );
  const list = watchList("shared", false, 1);
  expect((await list.next()).value).toMatchObject({
    type: "snapshot",
    runs: [{ runId: id, journalEpoch: 1, status: "failed" }],
  });
  const { manifestPath, manifest } = await unpublishedContinuation();
  const detail = Bun.spawnSync(
    [
      process.execPath,
      resolve(import.meta.dir, "../src/cli.ts"),
      "workflow",
      "watch",
      "--all",
      "--once",
      "--id",
      id,
    ],
    { env: { ...process.env, LOSOFT_TAUBE_HOME: home } },
  );
  expect(detail.exitCode).not.toBe(0);
  expect(detail.stderr.toString()).toContain(
    'taube.workflow.v1 {"mode":"detail","event":"failed","code":"observation_failed"}',
  );
  expect(detail.stdout.toString()).toBe("");

  const other = `wf-${randomUUID()}`;
  await createRun(other, launch, async (w) =>
    w.append("run_finished", null, end),
  );
  expect((await list.next()).value).toMatchObject({
    type: "run",
    run: { runId: other, status: "completed" },
  });
  if (process.platform === "linux") {
    await writeFile(
      manifestPath,
      JSON.stringify({
        ...manifest,
        epoch: 2,
        lastSeq: 3,
        owner: { ...manifest.owner, pid: 2147483647 },
      }),
    );
    expect((await list.next()).value).toMatchObject({
      type: "run",
      run: { runId: id, journalEpoch: 2, status: "interrupted" },
    });
  }
  await list.return(undefined);
});

test("watch expands a running generated spread and reconnects before the next child starts", async () => {
  const inner = {
    steps: {
      fan: {
        agent: "codex",
        prompt: "RAW_PROMPT",
        spread: "[1]",
        worktree: "shared",
      },
      later: { transform: "$fan.ok[0].value" },
    },
  };
  const workflow = {
    version: 1,
    steps: {
      declared: { agent: "codex", when: "false", prompt: "unused" },
      loop: {
        repeat: {
          max: 1,
          state: { init: '{"text":"RAW_STATE"}', next: "$state" },
        },
        steps: { make: { workflow: JSON.stringify(inner), readOnly: false } },
      },
    },
  };
  await installWorkflowAdapter(home, "codex-acp");
  const program = await validateWorkflow(JSON.stringify(workflow), home);
  expect(program.result.problems).toEqual([]);
  await createRun(
    id,
    { ...launch, workflow, cwd: home, settings: { stub: false } },
    async (journal) => {
      const stream = watchDetail(id, "shared", false, 1);
      const initial = (await stream.next()).value;
      if (initial?.type !== "tree") throw Error("missing initial tree");
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const run = runWorkflow(program, {
        cwd: home,
        edits: true,
        runId: id,
        event: (type, path, data) => journal.append(type, path, data),
        dispatch: async (t) => {
          held.resolve();
          await release.promise;
          return { sessionId: t.requestId, native: "peer", reply: "RAW_REPLY" };
        },
      });
      try {
        await Promise.race([
          held.promise,
          run.then((out) => {
            throw Error(`Child never started: ${out.error}`);
          }),
        ]);
        const observed: WorkflowStreamLine[] = [];
        for (;;) {
          const { value: line, done } = await stream.next();
          if (done) throw Error("Detail ended before child dispatch.");
          observed.push(line);
          if (line.type === "event" && line.event.type === "dispatch_started")
            break;
        }
        const reconnect = await collect(watchDetail(id, "shared", true));
        const [tree, ...prefix] = reconnect;
        if (tree?.type !== "tree") throw Error("missing reconnect tree");
        const parent = tree.nodes
          .find((n) => n.path === "loop")
          ?.children.find((n) => n.path === "loop#1.make");
        expect(parent?.children).toMatchObject([
          {
            path: "loop#1.make/fan",
            status: "running",
            children: [{ path: "loop#1.make/fan[0]", status: "running" }],
          },
          { path: "loop#1.make/later", status: "pending" },
        ]);
        expect(
          prefix
            .filter((line) => line.type === "event")
            .every((line) => line.event.seq <= tree.throughSeq),
        ).toBe(true);
        release.resolve();
        const outcome = await run;
        expect(outcome.error).toBeNull();
        journal.append("run_finished", null, end);
        const live = [...observed, ...(await collect(stream))];
        const { steps } = projection(replay(id).events);
        expect(
          steps.find((step) => step.path === "loop")?.children?.[0]
            .children?.[0].children?.[0].path,
        ).toBe("loop#1.make/fan[0]");
        const events = live.flatMap((line) =>
          line.type === "event" ? [line.event] : [],
        );
        const checked = events.filter((e) => e.type === "structure_checked");
        expect(checked).toHaveLength(1);
        expect(checked[0]).toMatchObject({
          path: "loop#1.make",
          data: { nodes: [{ status: "pending" }, { status: "pending" }] },
        });
        expect(checked[0].seq).toBeGreaterThan(initial.throughSeq);
        expect(checked[0].seq).toBeLessThan(
          events.find(
            (e) => e.type === "step_started" && e.path === "loop#1.make/fan",
          )?.seq ?? 0,
        );
        expect(events.find((e) => e.type === "state_changed")).toMatchObject({
          data: { round: 1, state: { type: "object", bytes: 20 } },
        });
        expect(live.at(-1)).toMatchObject({ type: "end", status: "completed" });
        expect(JSON.stringify([...live, ...reconnect])).not.toContain("RAW_");
      } finally {
        release.resolve();
        await run;
        await stream.return(undefined);
      }
      return true;
    },
  );
});
