import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as channel from "../src/session-channel.ts";
import * as sessionStore from "../src/sessions.ts";
import { publishJson } from "../src/sessions.ts";
import { workflowRead } from "../src/workflow-commands.ts";
import {
  createRun,
  lockedRun,
  readManifest,
  replay,
  runDirectory,
} from "../src/workflow-journal.ts";
import { WorkflowLimit } from "../src/workflow-lifecycle.ts";
import {
  publishTerminal,
  recoverResult,
  terminalResult,
} from "../src/workflow-result.ts";
import { commitOutcome } from "../src/workflow-store.ts";

let home: string;
let id: string;
let old: string | undefined;
const launch = {
  workflow: { version: 1 },
  inputs: {},
  cwd: ".",
  settings: {},
  limits: {},
  ownerDispatcher: "shared",
  caller: {
    host: "fixture",
    conversationId: "one",
    source: "provided" as const,
  },
};
const totals = { dispatches: 1, retries: 0, schemaRetries: 0, ms: 123 };
const end = { status: "completed", error: null, totals };
beforeEach(async () => {
  old = process.env.LOSOFT_TAUBE_HOME;
  home = await mkdtemp(join(tmpdir(), "workflow-store-"));
  process.env.LOSOFT_TAUBE_HOME = home;
  id = `wf-${randomUUID()}`;
});
afterEach(async () => {
  if (old === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = old;
  await rm(home, { recursive: true, force: true });
});
test("display-only declaration paths cannot be recorded as executions", async () => {
  await createRun(id, launch, async (writer) => {
    for (const path of ["rounds#*.review", "inspectDocs[*]"])
      expect(() => writer.append("step_started", path, {})).toThrow(
        "transition",
      );
    expect(writer.append("step_started", "rounds#1.review", {}).seq).toBe(2);
    return true;
  });
});

test("exclusive writer, private files and append-linear step history", async () => {
  await createRun(id, launch, async (writer) => {
    await expect(lockedRun(id, async () => true)).rejects.toThrow("busy");
    const file = join(writer.dir, "events.jsonl");
    const initial = (await stat(file)).size;
    const before = await bytesWritten();
    let appended = 0;
    for (let i = 0; i < 1000; i++) {
      const event = writer.append("step_finished", `step[${i}]`, {
        status: "completed",
        ms: 1,
        value: i,
      });
      appended += Buffer.byteLength(JSON.stringify(event)) + 1;
    }
    expect((await stat(file)).size).toBe(initial + appended);
    if (before !== null)
      expect(Number(await bytesWritten()) - before).toBeLessThan(appended * 2);
    writer.append("run_finished", null, end);
    expect(() => writer.append("state_changed", "step", {})).toThrow(
      "transition",
    );
    return true;
  });
  const result = await recoverResult(id);
  expect(result?.totals).toEqual(totals);
  for (const name of [
    "run.json",
    "writer.lock",
    "events.jsonl",
    "result-1.json",
  ]) {
    expect((await stat(join(runDirectory(id), name))).mode & 0o777).toBe(0o600);
  }
  expect((await stat(runDirectory(id))).mode & 0o777).toBe(0o700);
  expect(await workflowRead("stop", [id])).toEqual({ stopping: false });
});
test("journal ceiling leaves room for limit and terminal events", async () => {
  await createRun(
    id,
    launch,
    async (writer) => {
      try {
        writer.append("step_finished", "x", { value: "x".repeat(2048) });
        throw Error("Expected the journal ceiling to reject the append.");
      } catch (error) {
        if (!(error instanceof WorkflowLimit)) throw error;
        await commitOutcome(writer, {
          status: "failed",
          error: error.toJSON(),
          totals,
        });
      }
      return true;
    },
    65536 + 1024,
  );
  const events = replay(id).events;
  expect(events[1]).toMatchObject({
    epoch: 1,
    data: { limit: "journalBytes", path: "x" },
  });
  expect(events[2]).toMatchObject({
    epoch: 1,
    data: { status: "failed", error: events[1].data },
  });
  expect(events.map((e) => e.type)).toEqual([
    "run_started",
    "limit_reached",
    "run_finished",
  ]);
});
test("repairs publication for the current terminal epoch despite stale manifest and result", async () => {
  await createRun(id, launch, async (w) => {
    w.append("run_output", null, { output: "old" });
    w.append("run_finished", null, end);
    return true;
  });
  expect((await recoverResult(id))?.output).toBe("old");
  const dir = runDirectory(id);
  const base = replay(id).events[2];
  const next = { ...base, epoch: 2, seq: 4, type: "run_continued", data: {} };
  const file = join(dir, "events.jsonl");
  await appendFile(file, `${JSON.stringify(next)}\n`);
  expect(await recoverResult(id)).toBeNull();
  const events = [
    { ...next, seq: 5, type: "run_output", data: { output: "new" } },
    { ...base, epoch: 2, seq: 6 },
  ];
  await appendFile(
    file,
    `${events.map((e) => JSON.stringify(e)).join("\n")}\n{"v":`,
  );
  const m = await readManifest(id);
  expect(m.epoch).toBe(1);
  const result = await recoverResult(id);
  expect(result?.output).toBe("new");
  expect((await readManifest(id)).result).toEqual({
    epoch: 2,
    terminalSeq: 6,
    file: "result-2.json",
  });
  await publishJson(join(dir, "run.json"), m);
  expect(await recoverResult(id)).toEqual(result);
  expect(
    JSON.parse(await readFile(join(dir, "result-2.json"), "utf8")).result,
  ).toEqual(result);
  await appendFile(file, "invalid}\n");
  expect(() => replay(id)).toThrow();
});
test("publication failure after the terminal record preserves committed outcome", async () => {
  await createRun(id, launch, async (w) => {
    const terminal = w.append("run_finished", null, end);
    const result = terminalResult(w.manifest, replay(id).events);
    if (!result) throw Error("Expected terminal result.");
    const dest = join(w.dir, "result-1.json");
    await mkdir(dest);
    await expect(
      publishTerminal(w.manifest, terminal, result),
    ).rejects.toThrow();
    await rm(dest, { recursive: true });
    return true;
  });
  expect((await recoverResult(id))?.status).toBe("completed");
});
test("scope uses launching dispatcher across caller identities and dead owners fail closed", async () => {
  for (const [dispatcher, caller] of [
    ["shared", "one"],
    ["shared", "two"],
    ["other", "one"],
  ]) {
    await createRun(
      `wf-${randomUUID()}`,
      {
        ...launch,
        ownerDispatcher: dispatcher,
        caller: { ...launch.caller, conversationId: caller },
      },
      async () => true,
    );
  }
  const rows = await workflowRead("status", ["--dispatcher", "shared"]);
  expect(rows).toHaveLength(2);
  expect(await workflowRead("status", ["--all", "--limit", "1"])).toHaveLength(
    1,
  );
  await expect(workflowRead("status", ["--all", "--mine"])).rejects.toThrow();
  await createRun(id, launch, async (w) => {
    const owner = { ...w.manifest.owner, identity: null };
    await publishJson(join(w.dir, "run.json"), { ...w.manifest, owner });
    return true;
  });
  await expect(workflowRead("stop", [id])).rejects.toThrow("unknown");
  const m = await readManifest(id);
  const { currentOwner } = await import("../src/sessions.ts");
  const owner = await currentOwner();
  if (owner.identity) {
    owner.identity = owner.identity.replace(/:\d+$/, ":0");
    await publishJson(join(runDirectory(id), "run.json"), { ...m, owner });
    expect(await workflowRead("stop", [id])).toEqual({ stopping: false });
    expect(await workflowRead("status", [id])).toMatchObject({
      status: "interrupted",
    });
  }
  await expect(workflowRead("journal", ["../invalid"])).rejects.toThrow(
    "Invalid",
  );
});
test("writer repairs only the final fragment and refuses complete corrupt records", async () => {
  const { withRunWriter } = await import("../src/workflow-journal.ts");
  await createRun(id, launch, async (w) => {
    w.append("step_started", "a", {});
    return true;
  });
  const file = join(runDirectory(id), "events.jsonl");
  await appendFile(file, '{"partial');
  await withRunWriter(id, async (w) => {
    expect(w.append("step_finished", "a", { value: 1 }).seq).toBe(3);
    return true;
  });
  expect(replay(id).torn).toBe(false);
  await appendFile(file, "{}\n");
  await expect(withRunWriter(id, async () => true)).rejects.toThrow("sequence");
});
test("a failed write before terminal publication cannot publish success", async () => {
  await createRun(id, launch, async (w) => {
    w.close();
    expect(() => w.append("run_finished", null, end)).toThrow("closed");
    return true;
  });
  expect(await recoverResult(id)).toBeNull();
});
test("worktree binding requires the registered session and matching git admin marker", async () => {
  const { git, planWorktree, createWorktree } = await import(
    "../src/worktree.ts"
  );
  const { recordClaim, reconcileClaim } = await import(
    "../src/workflow-claims.ts"
  );
  const repo = join(home, "repo");
  await mkdir(repo);
  await git(repo, "init", "-b", "main");
  await git(
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const creator = randomUUID();
  const { tree, common } = await planWorktree(
    repo,
    "fixture",
    undefined,
    creator,
  );
  const requestId = "d0001";
  const claim = {
    runId: id,
    requestId,
    step: "s[0]",
    path: tree.path,
    branch: tree.branch,
    base: tree.base,
    relativeCwd: ".",
  };
  const session = {
    id: creator,
    dispatcher: id,
    requestId,
    worktree: tree,
  } as import("../src/contract.ts").SessionRecord;
  await createRun(id, launch, async (w) => {
    recordClaim(w, claim);
    expect(await reconcileClaim(w, claim, [])).toBeNull();
    expect(await reconcileClaim(w, claim, [session])).toBeNull();
    await createWorktree(tree, common);
    const admin = (
      await git(tree.path, "rev-parse", "--absolute-git-dir")
    ).trimEnd();
    const marker = join(admin, "taube.json");
    await publishJson(marker, { rootSessionId: creator, base: "wrong" });
    expect(await reconcileClaim(w, claim, [session])).toBeNull();
    await publishJson(marker, { rootSessionId: creator, base: tree.base });
    const binding = await reconcileClaim(w, claim, [session]);
    expect(binding?.creatorSessionId).toBe(creator);
    expect(await reconcileClaim(w, claim, [])).toEqual(binding);
    expect(
      replay(id).events.filter((e) => e.type === "worktree_bound"),
    ).toHaveLength(1);
    if (process.platform === "linux") {
      const { startSession } = await import("../src/sessions.ts");
      const child = await startSession("fixture", tree.path, id, creator, {
        requestId,
        worktree: tree,
        workflow: { runId: id, step: claim.step },
      });
      await child.finish("completed", 0);
      const { sessionRecordPath } = await import("../src/sessions.ts");
      const file = sessionRecordPath(session);
      const record = await Bun.file(file).json();
      record.owner.identity = record.owner.identity.replace(/:\d+$/, ":0");
      await publishJson(file, record);
      w.append("run_finished", null, end);
      const owner = {
        ...w.manifest.owner,
        identity: w.manifest.owner.identity?.replace(/:\d+$/, ":0") ?? null,
      };
      await publishJson(join(w.dir, "run.json"), { ...w.manifest, owner });
    }
    return true;
  });
  if (process.platform === "linux") {
    const { pruneSessions } = await import("../src/sessions-prune.ts");
    expect(
      await pruneSessions({ apply: true, dispatcher: "shared", maxBytes: "0" }),
    ).toMatchObject({ deletedRunIds: [id] });
    expect(await Bun.file(join(tree.path, ".git")).exists()).toBe(false);
  }
});
test("terminal evidence retains actual response, model and identity and treats ambiguous delivery as unknown", async () => {
  const { receiptEvidence } = await import("../src/workflow-dispatch.ts");
  const receipt = {
    status: "completed",
    exitCode: 0,
    text: "transcript",
    finalResponse: "raw response",
    sessionId: "session",
    acpSessionId: "native",
    selection: { confirmed: { model: "fixture" } },
    promptDelivered: true,
  };
  expect(receiptEvidence(0, JSON.stringify(receipt))).toMatchObject({
    status: "completed",
    reply: "raw response",
    confirmedModel: "fixture",
    sessionId: "session",
    acpSessionId: "native",
    promptDelivered: true,
  });
  for (const out of [
    "",
    "{",
    JSON.stringify({ ...receipt, status: "queued", promptDelivered: false }),
    JSON.stringify({ ...receipt, promptDelivered: false }),
  ]) {
    expect(receiptEvidence(null, out).promptDelivered).toBeNull();
  }
});
test("status values and journal tail preserve indexed paths, output and ordered summaries", async () => {
  await createRun(id, launch, async (w) => {
    w.append("step_started", "loop", {});
    const path = "loop#2.step[1]";
    w.append("step_started", "loop#2.step", {});
    w.append("step_started", path, {});
    w.append("dispatch_started", path, { requestId: "d0001" });
    w.append("step_finished", path, { value: 42, status: "completed", ms: 5 });
    w.append("step_finished", "loop#2.step", {
      value: [42],
      status: "completed",
      ms: 7,
    });
    w.append("step_finished", "loop", {
      value: { done: true },
      status: "completed",
      ms: 10,
    });
    w.append("run_output", null, { output: "ok" });
    w.append("run_finished", null, end);
    return true;
  });
  expect(await workflowRead("status", [id, "--values"])).toMatchObject({
    values: { "loop#2.step[1]": 42 },
  });
  const tail = await workflowRead("journal", [id, "--tail", "2"]);
  expect(tail).toMatchObject({
    runId: id,
    events: [{ type: "run_output" }, { type: "run_finished" }],
  });
  const result = await recoverResult(id);
  expect(result?.steps).toMatchObject([
    {
      path: "loop",
      dispatches: 1,
      children: [
        {
          path: "loop#2.step",
          dispatches: 1,
          children: [{ path: "loop#2.step[1]", ms: 5 }],
        },
      ],
    },
  ]);
});
test("an epoch result survives failure to publish its manifest reference", async () => {
  const { commitOutcome } = await import("../src/workflow-store.ts");
  const { rename } = await import("node:fs/promises");
  await createRun(id, launch, async (w) => {
    const manifest = join(w.dir, "run.json");
    await rename(manifest, join(w.dir, "original"));
    await mkdir(manifest);
    const failure = await commitOutcome(w, end).catch((e) => e);
    expect(failure.result.status).toBe("completed");
    expect(failure.message).toContain("publish");
    expect(
      JSON.parse(await readFile(join(w.dir, "result-1.json"), "utf8")).result,
    ).toEqual(failure.result);
    await rm(manifest, { recursive: true });
    await rename(join(w.dir, "original"), manifest);
    return true;
  });
  expect((await recoverResult(id))?.status).toBe("completed");
});

// Interrupts the current epoch and opens the next one the way a continuation
// does: a terminal record, a run_continued event and a republished manifest
// that names a live owner.
async function continueEpoch(runId: string) {
  const dir = runDirectory(runId);
  const file = join(dir, "events.jsonl");
  const last = replay(runId).events.at(-1);
  if (!last) throw Error("Expected journal events.");
  const added: (typeof last)[] = [];
  const add = (changes: Partial<typeof last>) => {
    const previous = added.at(-1) ?? last;
    added.push({
      ...previous,
      at: new Date().toISOString(),
      seq: previous.seq + 1,
      path: null,
      data: {},
      ...changes,
    });
  };
  if (last.type !== "run_finished")
    add({
      type: "run_finished",
      data: { status: "interrupted", error: "stopped", totals },
    });
  add({ type: "run_continued", epoch: (added.at(-1) ?? last).epoch + 1 });
  await appendFile(file, `${added.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const next = added[added.length - 1];
  const m = await readManifest(runId);
  await publishJson(join(dir, "run.json"), {
    ...m,
    epoch: next.epoch,
    lastSeq: next.seq,
    owner: await sessionStore.currentOwner(),
    status: "running",
    finishedAt: null,
  });
  return next.epoch;
}

// Registers an active child session of the run under its dispatch request.
async function childSession(runId: string, requestId: string) {
  const childId = randomUUID();
  const handle = await sessionStore.startSession(
    "fixture",
    home,
    runId,
    childId,
    { requestId, workflow: { runId, step: "step" } },
  );
  return { id: childId, handle };
}
async function childStatus(childId: string) {
  const sessions = await sessionStore.listSessions();
  return sessions.find((s) => s.id === childId)?.status;
}

test("a stop bound to a stale epoch is refused without reaching the successor", async () => {
  const stop = spyOn(channel, "stopSession").mockResolvedValue(undefined);
  const owners = spyOn(sessionStore, "ownerState").mockResolvedValue("alive");
  try {
    await createRun(id, launch, async (w) => {
      w.append("dispatch_started", "step", { requestId: "d0001" });
      return true;
    });
    const child = await childSession(id, "d0001");
    const epoch = await continueEpoch(id);
    expect(epoch).toBe(2);
    expect(await workflowRead("stop", [id, "--epoch", "1"])).toEqual({
      stopping: false,
      stale: true,
      epoch: 2,
    });
    expect(owners).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(await childStatus(child.id)).toBe("running");
    // The caller that observes the successor stops it through the same command.
    expect(await workflowRead("stop", [id, "--epoch", "2"])).toEqual({
      stopping: true,
    });
    expect(stop).toHaveBeenCalledWith(
      id,
      join(runDirectory(id), "control-2.json"),
    );
    await child.handle.finish("completed", 0);
  } finally {
    owners.mockRestore();
    stop.mockRestore();
  }
});

test("a continuation between observation and mutation refuses before dead-owner cleanup", async () => {
  const stop = spyOn(channel, "stopSession").mockResolvedValue(undefined);
  const owners = spyOn(sessionStore, "ownerState");
  try {
    await createRun(id, launch, async (w) => {
      w.append("dispatch_started", "step", { requestId: "d0001" });
      const owner = {
        ...w.manifest.owner,
        identity: w.manifest.owner.identity?.replace(/:\d+$/, ":0") ?? null,
      };
      await publishJson(join(w.dir, "run.json"), { ...w.manifest, owner });
      return true;
    });
    const child = await childSession(id, "d0001");
    // The continuation lands after the command observed the dead engine and
    // before it takes the writer lock to clean up the epoch's children.
    owners.mockImplementationOnce(async () => {
      await continueEpoch(id);
      return "dead";
    });
    expect(await workflowRead("stop", [id, "--epoch", "1"])).toEqual({
      stopping: false,
      stale: true,
      epoch: 2,
    });
    expect(owners).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(await childStatus(child.id)).toBe("running");
    await child.handle.finish("completed", 0);
  } finally {
    owners.mockRestore();
    stop.mockRestore();
  }
});

test("a matching epoch cleans up a dead engine and callers without one keep their result", async () => {
  const stop = spyOn(channel, "stopSession").mockResolvedValue(undefined);
  // Report a dead engine. Session records carry a lease and keep the real
  // state, so reading the run's children stays unaffected.
  const liveState = sessionStore.ownerState;
  const owners = spyOn(sessionStore, "ownerState").mockImplementation(
    async (owner) => (owner?.lease ? liveState(owner) : "dead"),
  );
  try {
    await createRun(id, launch, async (w) => {
      w.append("dispatch_started", "step", { requestId: "d0001" });
      return true;
    });
    const child = await childSession(id, "d0001");
    await expect(workflowRead("stop", [id, "--epoch", "0"])).rejects.toThrow(
      "Invalid integer option.",
    );
    await expect(workflowRead("stop", [id, "--epoch", "two"])).rejects.toThrow(
      "Invalid integer option.",
    );
    expect(await workflowRead("stop", [id, "--epoch", "1"])).toEqual({
      stopping: true,
    });
    expect(stop).toHaveBeenCalledWith(child.id);
    await child.handle.finish("interrupted", 130);
    // An existing caller supplies no condition and keeps the original result:
    // the dead engine of this epoch has no active child left to clean up.
    expect(await workflowRead("stop", [id])).toEqual({ stopping: false });
    const epoch = await continueEpoch(id);
    expect(await workflowRead("stop", [id])).toEqual({ stopping: false });
    // A terminal epoch stays distinguishable from a refused condition.
    await finishEpoch(id);
    expect(await workflowRead("stop", [id, "--epoch", String(epoch)])).toEqual({
      stopping: false,
    });
    expect(await workflowRead("stop", [id, "--epoch", "1"])).toEqual({
      stopping: false,
      stale: true,
      epoch,
    });
  } finally {
    owners.mockRestore();
    stop.mockRestore();
  }
});

async function finishEpoch(runId: string) {
  const { withRunWriter } = await import("../src/workflow-journal.ts");
  await withRunWriter(runId, async (w) => {
    w.append("run_finished", null, {
      status: "interrupted",
      error: "stopped",
      totals,
    });
    // lockedRun reads an undefined result as a busy writer.
    return true;
  });
}

async function bytesWritten() {
  if (process.platform !== "linux") return null;
  const stats = await readFile("/proc/self/io", "utf8");
  const value = /^wchar: (\d+)$/m.exec(stats);
  if (!value) throw Error("Missing process write counter.");
  return Number(value[1]);
}
test("an older terminal epoch cannot replace a newer manifest", async () => {
  await createRun(id, launch, async (w) => {
    w.append("run_finished", null, end);
    await publishJson(join(w.dir, "run.json"), {
      ...w.manifest,
      epoch: 2,
      lastSeq: 3,
    });
    return true;
  });
  await expect(recoverResult(id)).rejects.toThrow("ahead");
  expect((await readManifest(id)).epoch).toBe(2);
});

test.each([
  ["small control", "E".repeat(30000), false],
  ["large diagnostic", "E".repeat(100000), true],
  ["escaped and multibyte diagnostic", "\u0000😀".repeat(10000), true],
] as const)("near-limit publication: %s", async (_label, error, shortened) => {
  const { commitOutcome } = await import("../src/workflow-store.ts");
  const maximum = 1024 * 1024;
  const result = await createRun(
    id,
    launch,
    async (writer) => {
      writer.append("state_changed", "setup", {
        value: "x".repeat(maximum - 190 * 1024),
      });
      writer.append("step_started", "step", {});
      writer.append("step_finished", "step", {
        status: "failed",
        error,
        ms: 1,
      });
      return commitOutcome(writer, { status: "failed", error, totals });
    },
    maximum,
  );
  const { events, bytes } = replay(id);
  expect(bytes).toBeLessThanOrEqual(maximum);
  expect(events.at(-2)?.data.error === error).toBe(true);
  expect(events.at(-1)).toMatchObject({
    type: "run_finished",
    seq: 5,
    data: { status: "failed", error: result.error },
  });
  if (shortened) {
    expect(
      Buffer.byteLength(JSON.stringify(events.at(-1))) + 1,
    ).toBeLessThanOrEqual(64 * 1024);
    expect(String(result.error)).toContain("truncated");
    expect(String(result.error).startsWith(error.slice(0, 3))).toBe(true);
  } else {
    expect(result.error === error).toBe(true);
  }
  expect(await workflowRead("status", [id])).toMatchObject({
    status: "failed",
  });
  const manifest = await readManifest(id);
  expect(manifest.result).toEqual({
    epoch: 1,
    terminalSeq: 5,
    file: "result-1.json",
  });
  const file = join(runDirectory(id), "result-1.json");
  expect(JSON.parse(await readFile(file, "utf8")).result).toEqual(result);
  await rm(file);
  expect(await recoverResult(id)).toEqual(result);
});

test.skipIf(process.platform !== "linux")(
  "workflow-only prune selects oldest terminal by scoped bytes or age and skips unknown and active owners",
  async () => {
    const { pruneSessions } = await import("../src/sessions-prune.ts");
    async function sample(dispatcher: string, age: number, state: string) {
      const runId = `wf-${randomUUID()}`;
      await createRun(
        runId,
        { ...launch, ownerDispatcher: dispatcher },
        async (w) => {
          if (state === "unregistered")
            w.append("dispatch_started", "work", { requestId: "d0001" });
          if (state !== "running") w.append("run_finished", null, end);
          const owner = { ...w.manifest.owner };
          if (state === "unknown") owner.identity = null;
          else if (state !== "alive")
            owner.identity = owner.identity?.replace(/:\d+$/, ":0") ?? null;
          await publishJson(join(w.dir, "run.json"), { ...w.manifest, owner });
          return true;
        },
      );
      const journal = join(runDirectory(runId), "events.jsonl");
      const events = (await readFile(journal, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      for (const e of events)
        e.at = new Date(Date.now() - age * 86400000).toISOString();
      await Bun.write(
        journal,
        `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
      );
      return runId;
    }
    const oldest = await sample("shared", 35, "dead");
    const recent = await sample("shared", 1, "dead");
    const keep = [
      await sample("shared", 40, "unknown"),
      await sample("shared", 40, "alive"),
      await sample("shared", 40, "running"),
      await sample("shared", 40, "unregistered"),
      await sample("other", 40, "dead"),
    ];
    const options = { dispatcher: "shared", apply: false };
    expect(await pruneSessions({ ...options, olderThan: "30d" })).toMatchObject(
      { selectedRunIds: [oldest] },
    );
    expect(await pruneSessions({ ...options, maxBytes: "1" })).toMatchObject({
      selectedRunIds: [oldest, recent],
    });
    expect(
      await pruneSessions({ ...options, maxBytes: "1", apply: true }),
    ).toMatchObject({ deletedRunIds: [oldest, recent] });
    for (const id of keep) expect((await readManifest(id)).runId).toBe(id);
  },
);
