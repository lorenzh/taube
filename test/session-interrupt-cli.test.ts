import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionRecord } from "../src/contract.ts";
import { openSessionChannel } from "../src/session-channel.ts";
import type { TestScenario } from "../src/test-acp.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const testAcp = resolve(import.meta.dir, "../src/taube-test-acp.ts");
const node = Bun.which("node") ?? "node";
const note =
  "The previous step was interrupted. Check the current state before continuing.\n\n";
const uuid = expect.stringMatching(
  /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i,
);
const children: ReturnType<typeof Bun.spawn>[] = [];
let home: string;
let workspace: string;
let state: string;
let dispatchNodeArgs: string[];

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "taube-interrupt-")));
  workspace = join(home, "workspace");
  state = join(home, "state");
  dispatchNodeArgs = [];
  await mkdir(workspace);
});

afterEach(async () => {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  await Promise.all(children.splice(0).map((child) => child.exited));
  await rm(home, { recursive: true, force: true });
});

async function scenario(steps: TestScenario["steps"]) {
  const path = join(home, "scenario.json");
  await writeFile(path, JSON.stringify({ steps }));
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        codex: { argv: [process.execPath, testAcp, "--scenario", path] },
      },
    }),
  );
}

// A null dispatcher leaves only the detected caller to identify the actor.
function start(args: string[], dispatcher: string | null = "lead") {
  const child = Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      ...(args[0] === "dispatch" ? dispatchNodeArgs : []),
      cli,
      ...args,
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        HOME: home,
        LOSOFT_TAUBE_HOME: state,
        TAUBE_DISPATCHER: dispatcher ?? undefined,
        TAUBE_PROCESS_OWNER: undefined,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: scaled(60_000),
      killSignal: "SIGKILL",
    },
  );
  children.push(child);
  const done = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([status, out, err]) => ({ status, out, err }));
  return { child, done };
}

function run(args: string[], dispatcher?: string | null) {
  return start(args, dispatcher).done;
}

async function json(args: string[], dispatcher?: string) {
  const result = await run(args, dispatcher);
  expect(result.status, result.err).toBe(0);
  return JSON.parse(result.out);
}

async function waitFor<T>(probe: () => Promise<T | undefined>, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Condition not reached.");
    await Bun.sleep(25);
  }
}

async function journal(id: string) {
  const text = await readFile(join(state, "turns", `${id}.ndjson`), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

async function record(id: string): Promise<SessionRecord> {
  return JSON.parse(
    await readFile(join(state, "sessions", `${id}.json`), "utf8"),
  ).session;
}

// Starts a foreground dispatch and returns once its first turn runs.
async function dispatch(prompt: string, ...args: string[]) {
  const running = start([
    "dispatch",
    "codex",
    "--cwd",
    workspace,
    "--output",
    "json",
    "--prompt",
    prompt,
    ...args,
  ]);
  const id = await waitFor(async () => {
    const sessions = await json(["sessions", "--all"]);
    const id: string | undefined = sessions.sessions[0]?.id;
    if (!id) return;
    const entries = await journal(id);
    return entries.some((entry) => entry.type === "start") ? id : undefined;
  });
  return { running, id };
}

function interrupt(id: string, prompt: string, ...args: string[]) {
  return run([
    "sessions",
    "send",
    id,
    "--interrupt",
    "--prompt",
    prompt,
    ...args,
  ]);
}

test(
  "an interrupt cancels the running turn and continues the same run with the new message",
  async () => {
    await scenario([
      { prompt: "work", text: "never", delayMs: 10_000 },
      { prompt: `${note}new plan`, text: "new answer" },
      { prompt: "afterwards", text: "queued answer", delayMs: 1_500 },
    ]);
    const { running, id } = await dispatch("work");
    const watch = start(["sessions", "watch", "--id", id]);
    const deltas = start(["sessions", "turns", id, "--watch", "--deltas"]);
    const queued = await json([
      "sessions",
      "send",
      id,
      "--prompt",
      "afterwards",
    ]);
    const sent = await interrupt(id, "new plan");
    expect(sent.status, sent.err).toBe(0);
    const receipt = JSON.parse(sent.out);
    expect(sent.out.trim().split("\n")).toHaveLength(1);
    expect(receipt).toEqual({
      sessionId: id,
      messageId: uuid,
      status: "delivered",
      turn: 2,
      interrupted: { turn: 1, at: expect.any(String) },
      discarded: [],
    });

    // Foreground dispatch stays attached and reports the final run.
    const finished = await running.done;
    expect(finished.status).toBe(0);
    expect(finished.err).toContain("taube: turn 1 interrupted by lead");
    const result = JSON.parse(finished.out);
    expect(result).toMatchObject({
      sessionId: id,
      status: "completed",
      exitCode: 0,
      finalResponse: "queued answer",
      interrupted: [
        {
          turn: 1,
          messageId: receipt.messageId,
          dispatcher: "lead",
          at: receipt.interrupted.at,
          outcome: "redirected",
        },
      ],
    });

    const entries = await journal(id);
    const ends = entries.filter((entry) => entry.type === "end");
    // One end per turn; the cancelled turn's end carries the link.
    expect(ends.map((entry) => entry.number)).toEqual([1, 2, 3]);
    expect(ends[0]).toMatchObject({
      number: 1,
      status: "interrupted",
      stopReason: "cancelled",
      interruptedBy: {
        messageId: receipt.messageId,
        dispatcher: "lead",
        caller: { host: "grok", conversationId: "fixture" },
        at: receipt.interrupted.at,
        outcome: "redirected",
      },
    });
    expect(
      entries.findIndex(
        (entry) => entry.type === "start" && entry.number === 2,
      ),
    ).toBeGreaterThan(entries.indexOf(ends[0]));
    const starts = entries.filter((entry) => entry.type === "start");
    expect(starts.map((entry) => [entry.number, entry.messageId])).toEqual([
      [1, undefined],
      [2, receipt.messageId],
      [3, queued.messageId],
    ]);
    expect(starts[1].prompt).toBe(`${note}new plan`);

    const turns = await json(["sessions", "turns", id]);
    expect(turns.turns).toMatchObject([
      {
        number: 1,
        status: "interrupted",
        interruptedBy: { outcome: "redirected" },
      },
      {
        number: 2,
        messageId: receipt.messageId,
        promptDelivered: true,
        status: "completed",
      },
      { number: 3, messageId: queued.messageId, status: "completed" },
    ]);

    const stream = (await deltas.done).out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const turnEnds = stream.filter((delta) => delta.type === "turn_end");
    expect(turnEnds.map((delta) => delta.turn)).toEqual([1, 2, 3]);
    const end = stream.findIndex(
      (delta) => delta.type === "turn_end" && delta.turn === 1,
    );
    expect(stream[end].interruptedBy).toMatchObject({
      messageId: receipt.messageId,
      outcome: "redirected",
    });
    expect(stream.slice(end + 1).find((d) => d.type === "turn")).toMatchObject({
      turn: { number: 2, messageId: receipt.messageId },
    });

    const statuses = (await watch.done).out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      statuses.some(
        (event) =>
          event.type === "status" &&
          event.session.status === "running" &&
          event.session.interrupted?.[0]?.outcome === "redirected",
      ),
    ).toBe(true);

    const waited = await json(["sessions", "wait", id, "--include-result"]);
    expect(waited.sessions[0]).toMatchObject({
      interrupted: [{ turn: 1, outcome: "redirected" }],
      result: { turnNumber: 3, text: "queued answer" },
    });
    const first = await json([
      "sessions",
      "wait",
      id,
      "--exact-turn",
      "1",
      "--include-result",
    ]);
    expect(first.sessions[0]).toMatchObject({
      id,
      turnNumber: 1,
      exactTurn: {
        number: 1,
        status: "interrupted",
        stopReason: "cancelled",
        interruptedBy: { messageId: receipt.messageId },
      },
      result: null,
    });
    const second = await json([
      "sessions",
      "wait",
      id,
      "--exact-turn",
      "2",
      "--include-result",
    ]);
    expect(second.sessions[0]).toMatchObject({
      exactTurn: { number: 2, status: "completed", stopReason: "end_turn" },
      result: { turnNumber: 2, text: "new answer" },
    });
    const impossible = await run(["sessions", "wait", id, "--exact-turn", "4"]);
    expect(impossible.status).toBe(1);
    expect(impossible.err).toContain(`Session ${id} has no turn 4.`);
  },
  scaled(60_000),
);

test(
  "--exact-turn returns when the awaited turn ends although the run continues",
  async () => {
    await scenario([
      { prompt: "work", text: "never", delayMs: 10_000 },
      { prompt: `${note}next`, text: "redirected" },
      { prompt: "later", text: "slow answer", delayMs: 3_000 },
    ]);
    const { running, id } = await dispatch("work");
    await json(["sessions", "send", id, "--prompt", "later"]);
    const waiting = start([
      "sessions",
      "wait",
      id,
      "--exact-turn",
      "1",
      "--include-result",
    ]);
    expect((await interrupt(id, "next")).status).toBe(0);
    const waited = await waiting.done;
    expect(waited.status, waited.err).toBe(0);
    const [entry] = JSON.parse(waited.out).sessions;
    expect(entry).toMatchObject({
      status: "running",
      exactTurn: { number: 1, status: "interrupted" },
      result: null,
    });
    expect((await running.done).status).toBe(0);
  },
  scaled(60_000),
);

test(
  "--discard-queued drops the backlog, --force admits another dispatcher and the configured note is off",
  async () => {
    await scenario([
      { prompt: "work", text: "never", delayMs: 10_000, onCancel: "error" },
      { prompt: "redirect", text: "redirected" },
    ]);
    const set = await run(["config", "set", "defaults.interruptNote", "false"]);
    expect(set.status, set.err).toBe(0);
    const { running, id } = await dispatch("work");
    expect((await record(id)).interruptNote).toBe(false);
    const backlog = await json(["sessions", "send", id, "--prompt", "old"]);

    const foreign = await run(
      [
        "sessions",
        "send",
        id,
        "--dispatcher",
        "lead",
        "--interrupt",
        "--prompt",
        "redirect",
      ],
      "other",
    );
    expect(foreign.status).toBe(1);
    expect(JSON.parse(foreign.out)).toEqual({
      sessionId: id,
      status: "error",
      code: "not_owner",
      message: `Session ${id} belongs to dispatcher lead. Use --force to interrupt.`,
    });
    expect(foreign.err).toBe(
      `taube: Session ${id} belongs to dispatcher lead. Use --force to interrupt.\n`,
    );

    // The -32800 reply to Taube's own cancel counts as a cancelled turn.
    const forced = await run(
      [
        "sessions",
        "send",
        id,
        "--dispatcher",
        "lead",
        "--interrupt",
        "--force",
        "--discard-queued",
        "--prompt",
        "redirect",
      ],
      "other",
    );
    expect(forced.status, forced.err).toBe(0);
    const receipt = JSON.parse(forced.out);
    expect(receipt).toMatchObject({
      status: "delivered",
      turn: 2,
      discarded: [backlog.messageId],
    });
    const finished = await running.done;
    expect(finished.status).toBe(0);
    expect(finished.err).toContain("taube: turn 1 interrupted by other");
    const turns = await json(["sessions", "turns", id]);
    expect(turns.turns[0].interruptedBy).toMatchObject({
      dispatcher: "other",
      outcome: "redirected",
    });
    expect(turns.turns[1].prompt).toBe("redirect");
    expect(turns.messages).toEqual([
      expect.objectContaining({
        messageId: backlog.messageId,
        status: "discarded",
        reason: "interrupt",
        turnNumber: null,
      }),
      expect.objectContaining({
        messageId: receipt.messageId,
        status: "delivered",
        turnNumber: 2,
      }),
    ]);
  },
  scaled(60_000),
);

test(
  "an interrupt cancels pending permissions once without failing the run, and late answers are stale",
  async () => {
    await scenario([
      { prompt: "work", text: "never", permission: true },
      { prompt: `${note}go on`, text: "allowed", permission: true },
    ]);
    const { running, id } = await dispatch(
      "work",
      "--permission-mode",
      "caller",
    );
    const pending = async () => {
      const listed = await json(["sessions", "permissions", id]);
      return listed.requests[0]?.requestId as string | undefined;
    };
    const first = await waitFor(pending);
    const sent = await interrupt(id, "go on");
    expect(JSON.parse(sent.out)).toMatchObject({
      status: "delivered",
      turn: 2,
    });

    const answer = (requestId: string) =>
      run(["sessions", "permission", id, requestId, "--option", "allow"]);
    const live = await answer(first);
    expect(live.status).toBe(1);
    expect(JSON.parse(live.out)).toEqual({ error: "stale" });
    expect(live.err).toBe(
      `taube: Permission request ${first} was cancelled by an interrupt (stale).\n`,
    );

    // The broker still serves the replacement turn.
    const second = await waitFor(async () => {
      const id = await pending();
      return id === first ? undefined : id;
    });
    expect((await answer(second)).status).toBe(0);
    const finished = await running.done;
    expect(finished.status, finished.err).toBe(0);
    expect(JSON.parse(finished.out)).toMatchObject({
      status: "completed",
      finalResponse: "allowed",
    });

    const decisions = (await journal(id)).filter(
      (entry) => entry.type === "permission" && entry.requestId === first,
    );
    expect(
      decisions.filter((entry) => entry.decidedBy === "interrupt"),
    ).toEqual([
      expect.objectContaining({ outcome: "cancelled", decidedBy: "interrupt" }),
    ]);
    const closed = await answer(first);
    expect(closed.status).toBe(1);
    expect(JSON.parse(closed.out)).toEqual({ error: "stale" });
  },
  scaled(60_000),
);

test(
  "a turn that ignores its cancel is stopped after the grace period",
  async () => {
    await scenario([
      { prompt: "work", text: "late", delayMs: 10_000, onCancel: "ignore" },
    ]);
    const { running, id } = await dispatch("work");
    const queued = await json(["sessions", "send", id, "--prompt", "later"]);
    const first = start([
      "sessions",
      "send",
      id,
      "--interrupt",
      "--interrupt-timeout-ms",
      "1500",
      "--prompt",
      "redirect",
    ]);
    await Bun.sleep(400);
    const second = await interrupt(id, "again");
    expect(second.status).toBe(1);
    expect(JSON.parse(second.out)).toMatchObject({
      sessionId: id,
      status: "error",
      code: "interrupt_pending",
    });

    const forced = await first.done;
    expect(forced.status, forced.err).toBe(2);
    const receipt = JSON.parse(forced.out);
    expect(receipt).toEqual({
      sessionId: id,
      messageId: uuid,
      status: "forced_stop",
      interrupted: { turn: 1, at: expect.any(String) },
      next: `taube sessions continue ${id}`,
    });
    // The journal and the terminal record are final before the receipt.
    expect(await record(id)).toMatchObject({
      status: "interrupted",
      failure: { code: "interrupt_timeout" },
      interrupted: [{ turn: 1, outcome: "forced_stop" }],
    });
    const entries = await journal(id);
    expect(entries.find((entry) => entry.type === "end")).toMatchObject({
      number: 1,
      status: "interrupted",
      stopReason: null,
      interruptedBy: { messageId: receipt.messageId, outcome: "forced_stop" },
    });
    const discarded = entries.filter((entry) => entry.type === "discarded");
    expect(discarded).toEqual(
      expect.arrayContaining([
        {
          type: "discarded",
          messageId: receipt.messageId,
          reason: "forced_stop",
        },
        {
          type: "discarded",
          messageId: queued.messageId,
          reason: "forced_stop",
        },
      ]),
    );
    expect((await running.done).status).toBe(130);
  },
  scaled(60_000),
);

test(
  "end_turn winning the race queues the message as an ordinary follow-up",
  async () => {
    await scenario([
      { prompt: "work", text: "finished", delayMs: 1_500, onCancel: "ignore" },
      { prompt: "late", text: "follow-up" },
    ]);
    const { running, id } = await dispatch("work");
    const sent = await interrupt(id, "late");
    expect(sent.status, sent.err).toBe(0);
    expect(JSON.parse(sent.out)).toEqual({
      sessionId: id,
      messageId: uuid,
      status: "queued",
      interrupted: null,
    });
    expect((await running.done).status).toBe(0);
    const turns = await json(["sessions", "turns", id]);
    expect(turns.turns).toMatchObject([
      { number: 1, status: "completed" },
      { number: 2, prompt: "late", messageId: JSON.parse(sent.out).messageId },
    ]);
    expect(turns.turns[0].interruptedBy).toBeUndefined();
  },
  scaled(60_000),
);

test(
  "another terminal outcome wins and the replacement is discarded",
  async () => {
    await scenario([
      {
        prompt: "work",
        error: { code: -32603, message: "boom" },
        delayMs: 1_500,
        onCancel: "ignore",
      },
    ]);
    const { running, id } = await dispatch("work");
    const sent = await interrupt(id, "redirect");
    expect(sent.status).toBe(1);
    const reply = JSON.parse(sent.out);
    expect(reply).toMatchObject({
      sessionId: id,
      status: "error",
      code: "not_running",
    });
    expect(reply.message).toContain(`Session ${id} is failed.`);
    expect((await running.done).status).toBe(1);
    expect((await record(id)).status).toBe("failed");
    const discarded = (await journal(id)).filter(
      (entry) => entry.type === "discarded",
    );
    expect(discarded).toEqual([
      { type: "discarded", messageId: uuid, reason: "interrupt" },
    ]);
  },
  scaled(60_000),
);

test(
  "interrupt usage, selection and state errors are one JSON line",
  async () => {
    await scenario([{ prompt: "work", text: "done" }]);
    const plain = await run(["sessions", "send", "x", "--discard-queued"]);
    expect(plain).toMatchObject({ status: 1, out: "" });
    expect(plain.err).toContain(
      "--discard-queued, --force and --interrupt-timeout-ms require --interrupt.",
    );
    const timeout = await run([
      "sessions",
      "send",
      "x",
      "--interrupt",
      "--interrupt-timeout-ms",
      "0",
    ]);
    expect(timeout.status).toBe(1);
    expect(JSON.parse(timeout.out)).toEqual({
      sessionId: null,
      status: "error",
      code: "usage",
      message: "--interrupt-timeout-ms must be a positive integer.",
    });
    const missing = await interrupt("missing", "x");
    expect(JSON.parse(missing.out)).toMatchObject({
      sessionId: null,
      code: "not_found",
    });

    const done = await run([
      "dispatch",
      "codex",
      "--cwd",
      workspace,
      "--output",
      "json",
      "--prompt",
      "work",
    ]);
    const { sessionId } = JSON.parse(done.out);
    const ended = await interrupt(sessionId, "x");
    expect(ended.status).toBe(1);
    const reply = JSON.parse(ended.out);
    expect(reply).toMatchObject({ sessionId, code: "not_running" });
    expect(reply.message).toContain(`Session ${sessionId} is completed.`);
    expect(reply.message).toContain("Next: taube sessions resume");

    const usage = await run([
      "sessions",
      "wait",
      sessionId,
      "x",
      "--exact-turn",
      "1",
    ]);
    expect(usage.status).toBe(1);
    expect(usage.err).toContain("Usage: taube sessions wait ID --exact-turn N");
    const exact = await json([
      "sessions",
      "wait",
      sessionId,
      "--exact-turn",
      "1",
    ]);
    expect(exact.sessions[0]).toMatchObject({
      exactTurn: { number: 1, status: "completed" },
    });
    expect(exact.sessions[0].result).toBeUndefined();
  },
  scaled(60_000),
);

const handoffAgent = resolve(
  import.meta.dir,
  "../fixtures/interrupt-exit-agent.ts",
);

async function useHandoffAgent(...args: string[]) {
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        codex: { argv: [process.execPath, handoffAgent, ...args] },
      },
    }),
  );
}

test.each([
  ["exit", ["not_running", "outcome_unknown"]],
  // A session-wide update does not show that the adapter took the prompt.
  ["usage", ["outcome_unknown"]],
])(
  "an adapter lost during the handoff (%s) leaves a plain interrupted turn and keeps the backlog",
  async (mode, codes) => {
    await useHandoffAgent(mode);
    const { running, id } = await dispatch("work");
    const backlog = await json(["sessions", "send", id, "--prompt", "queued"]);
    const sent = await interrupt(id, "next", "--discard-queued");
    expect(sent.status).toBe(1);
    expect(codes).toContain(JSON.parse(sent.out).code);
    expect((await running.done).status).not.toBe(0);
    const entries = await journal(id);
    expect(entries.filter((entry) => entry.type === "start")).toHaveLength(1);
    const end = entries.find((entry) => entry.type === "end");
    expect(end).toMatchObject({
      number: 1,
      status: "interrupted",
      stopReason: "cancelled",
    });
    expect(end.interruptedBy).toBeUndefined();
    expect(
      entries.some(
        (entry) =>
          entry.type === "discarded" && entry.messageId === backlog.messageId,
      ),
    ).toBe(false);
    expect((await record(id)).interrupted).toBeUndefined();
  },
  scaled(60_000),
);

test(
  "a silent replacement settles at the deadline and a later interrupt cancels it",
  async () => {
    const gate = join(home, "gate");
    await useHandoffAgent("silent", gate);
    const { running, id } = await dispatch("work");
    const first = start([
      "sessions",
      "send",
      id,
      "--interrupt",
      "--interrupt-timeout-ms",
      "1000",
      "--prompt",
      "next",
    ]);
    await waitFor(
      async () => (await Bun.file(`${gate}-read`).exists()) || undefined,
    );
    // The cancelled turn ends within the bounded handoff.
    const exact = await run([
      "sessions",
      "wait",
      id,
      "--exact-turn",
      "1",
      "--timeout-ms",
      "3000",
    ]);
    expect(exact.status, exact.err).toBe(0);
    expect(JSON.parse(exact.out).sessions[0]).toMatchObject({
      status: "running",
      exactTurn: { number: 1, status: "interrupted", stopReason: "cancelled" },
    });
    const sent = await first.done;
    expect(sent.status).toBe(1);
    expect(JSON.parse(sent.out)).toMatchObject({ code: "outcome_unknown" });

    // The silent replacement is still the outstanding prompt; it is cancelled.
    const second = await interrupt(id, "again");
    expect(second.status, second.out).toBe(0);
    const receipt = JSON.parse(second.out);
    expect(receipt).toMatchObject({
      status: "delivered",
      turn: 3,
      interrupted: { turn: 2 },
    });
    expect((await running.done).status).toBe(0);
    const turns = (await json(["sessions", "turns", id])).turns;
    expect(turns.map((turn: { prompt: string }) => turn.prompt)).toEqual([
      "work",
      `${note}next`,
      `${note}again`,
    ]);
    // The cancel reply is itself a correlated response to the first replacement.
    expect(turns[0].interruptedBy).toMatchObject({
      messageId: turns[1].messageId,
      outcome: "redirected",
    });
    expect(turns[1]).toMatchObject({
      status: "interrupted",
      interruptedBy: { messageId: receipt.messageId, outcome: "redirected" },
    });
    expect(turns[0].finishedAt <= turns[1].startedAt).toBe(true);
  },
  scaled(60_000),
);

test(
  "late confirmation links the replacement and discards only the reserved backlog",
  async () => {
    const gate = join(home, "gate");
    await useHandoffAgent("silent", gate);
    const { running, id } = await dispatch("work");
    const backlog = await json(["sessions", "send", id, "--prompt", "backlog"]);
    const sent = await interrupt(
      id,
      "next",
      "--discard-queued",
      "--interrupt-timeout-ms",
      "1000",
    );
    expect(sent.status).toBe(1);
    expect(JSON.parse(sent.out)).toMatchObject({ code: "outcome_unknown" });
    const later = await json(["sessions", "send", id, "--prompt", "later"]);
    await writeFile(gate, "");
    expect((await running.done).status).toBe(0);

    const entries = await journal(id);
    const starts = entries.filter((entry) => entry.type === "start");
    expect(starts.map((entry) => entry.prompt)).toEqual([
      "work",
      `${note}next`,
      "later",
    ]);
    expect(starts[2].messageId).toBe(later.messageId);
    const ends = entries.filter((entry) => entry.type === "end");
    expect(ends.map((entry) => entry.number)).toEqual([1, 2, 3]);
    expect(ends[0].interruptedBy).toMatchObject({
      messageId: starts[1].messageId,
      outcome: "redirected",
    });
    const discarded = entries.find((entry) => entry.type === "discarded");
    expect(discarded).toMatchObject({
      messageId: backlog.messageId,
      reason: "interrupt",
    });
    expect(entries.indexOf(ends[0])).toBeLessThan(entries.indexOf(discarded));
    expect(entries.indexOf(discarded)).toBeLessThan(entries.indexOf(starts[1]));
    expect((await record(id)).interrupted).toMatchObject([
      { turn: 1, outcome: "redirected", messageId: starts[1].messageId },
    ]);
  },
  scaled(60_000),
);

test(
  "forced stop journals the silent replacement named in its receipt",
  async () => {
    const gate = join(home, "gate");
    await useHandoffAgent("silent", gate, "600");
    const { running, id } = await dispatch("work");
    const deltas = start(["sessions", "turns", id, "--watch", "--deltas"]);
    const first = await interrupt(id, "next", "--interrupt-timeout-ms", "1800");
    expect(first.status).toBe(1);
    expect(JSON.parse(first.out)).toMatchObject({ code: "outcome_unknown" });
    expect(await Bun.file(`${gate}-read`).exists()).toBe(true);

    const forced = await interrupt(
      id,
      "again",
      "--interrupt-timeout-ms",
      "100",
    );
    expect(forced.status, forced.out).toBe(2);
    const receipt = JSON.parse(forced.out);
    expect(receipt.interrupted.turn).toBe(2);
    expect((await record(id)).interrupted).toMatchObject([
      { turn: 2, messageId: receipt.messageId, outcome: "forced_stop" },
    ]);
    const entries = await journal(id);
    expect(
      entries.filter((entry) => entry.type === "end").map((e) => e.number),
    ).toEqual([1, 2]);
    expect(
      entries.find((entry) => entry.type === "start" && entry.number === 2),
    ).toMatchObject({ prompt: `${note}next`, messageId: uuid });
    const expectedEnd = {
      status: "interrupted",
      stopReason: null,
      interruptedBy: { outcome: "forced_stop", messageId: receipt.messageId },
    };
    expect(
      entries.find((entry) => entry.type === "end" && entry.number === 2),
    ).toMatchObject(expectedEnd);
    const turns = (await json(["sessions", "turns", id])).turns;
    expect(turns[1]).toMatchObject({ number: 2, ...expectedEnd });
    expect(turns[0].interruptedBy).toBeUndefined();
    const stream = (await deltas.done).out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const ends = stream.filter((event) => event.type === "turn_end");
    expect(ends.map((event) => event.turn)).toEqual([1, 2]);
    expect(ends[1]).toMatchObject({ turn: 2, ...expectedEnd });
    expect((await running.done).status).toBe(130);
  },
  scaled(60_000),
);

test(
  "exact-turn wait sees cancellation while the replacement is still silent",
  async () => {
    const gate = join(home, "gate");
    await useHandoffAgent("silent", gate);
    const { running, id } = await dispatch("work");
    const sent = interrupt(id, "next", "--interrupt-timeout-ms", "5000");
    await waitFor(
      async () => (await Bun.file(`${gate}-read`).exists()) || undefined,
    );
    const exact = await run([
      "sessions",
      "wait",
      id,
      "--exact-turn",
      "1",
      "--timeout-ms",
      "250",
      "--include-result",
    ]);
    expect(exact.status, exact.err).toBe(0);
    const entry = JSON.parse(exact.out).sessions[0];
    expect(entry).toMatchObject({
      status: "running",
      exactTurn: { number: 1, status: "interrupted", stopReason: "cancelled" },
      result: null,
    });
    expect(entry.exactTurn.interruptedBy).toBeUndefined();
    expect((await journal(id)).filter((event) => event.type === "end")).toEqual(
      [],
    );
    await writeFile(gate, "");
    expect((await sent).status).toBe(0);
    expect((await running.done).status).toBe(0);
    expect(
      (await journal(id)).find((event) => event.type === "end"),
    ).toMatchObject({
      finishedAt: entry.exactTurn.finishedAt,
      interruptedBy: { outcome: "redirected" },
    });
  },
  scaled(60_000),
);

async function blockReplacementJournalWrite(gate: string) {
  const preload = join(home, "journal-gate.cjs");
  await writeFile(
    preload,
    `
const fs = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const { setTimeout: delay } = require("node:timers/promises");
const open = fs.open;
const gate = ${JSON.stringify(gate)};
fs.open = async function (path, ...args) {
  const file = await open(path, ...args);
  if (typeof path !== "string" || !path.endsWith(".ndjson") || args[0] !== "ax")
    return file;
  const append = file.appendFile.bind(file);
  file.appendFile = async function (data, ...options) {
    if (data.includes('"type":"start","number":2,')) {
      await fs.writeFile(gate + "-blocked", "");
      while (true) {
        try { await fs.access(gate); break; }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        await delay(20);
      }
    }
    return append(data, ...options);
  };
  return file;
};
syncBuiltinESMExports();
`,
  );
  dispatchNodeArgs = ["--require", preload];
}

test(
  "confirmed redirect survives a journal write crossing the receipt deadline",
  async () => {
    const adapterGate = join(home, "adapter");
    const journalGate = join(home, "journal");
    await useHandoffAgent("confirm", adapterGate);
    await blockReplacementJournalWrite(journalGate);
    const { running, id } = await dispatch("work");
    try {
      const sent = interrupt(id, "next", "--interrupt-timeout-ms", "1500");
      await waitFor(
        async () =>
          (await Bun.file(`${journalGate}-blocked`).exists()) || undefined,
      );
      const reply = await sent;
      expect(reply.status).toBe(1);
      expect(JSON.parse(reply.out)).toMatchObject({ code: "outcome_unknown" });
    } finally {
      await writeFile(journalGate, "");
      await writeFile(adapterGate, "");
    }
    const result = await running.done;
    expect(result.status, result.err).toBe(0);
    const entries = await journal(id);
    const link = entries.find((entry) => entry.type === "end").interruptedBy;
    expect(link).toMatchObject({ outcome: "redirected", messageId: uuid });
    const metadata = [
      { turn: 1, messageId: link.messageId, outcome: "redirected" },
    ];
    expect((await record(id)).interrupted).toMatchObject(metadata);
    expect(JSON.parse(result.out).interrupted).toMatchObject(metadata);
  },
  scaled(60_000),
);

test(
  "the handoff deadline does not restart after a slow cancel, so a retry is never pending",
  async () => {
    const gate = join(home, "gate");
    await useHandoffAgent("silent", gate, "2400");
    const { running, id } = await dispatch("work");
    const began = Date.now();
    const sent = await interrupt(id, "next", "--interrupt-timeout-ms", "3000");
    const elapsed = Date.now() - began;
    expect(sent.status).toBe(1);
    expect(JSON.parse(sent.out)).toMatchObject({ code: "outcome_unknown" });
    // One grace period covers the cancel and the handoff.
    expect(elapsed).toBeLessThan(4_500);
    const retry = await interrupt(
      id,
      "retry",
      "--interrupt-timeout-ms",
      "5000",
    );
    expect(retry.status, retry.out).toBe(0);
    expect(JSON.parse(retry.out)).toMatchObject({ status: "delivered" });
    expect((await running.done).status).toBe(0);
  },
  scaled(60_000),
);

test(
  "the cancelled turn keeps its reported model",
  async () => {
    await useHandoffAgent("model");
    const { running, id } = await dispatch("work");
    expect((await interrupt(id, "next")).status).toBe(0);
    expect((await running.done).status).toBe(0);
    const end = (await journal(id)).find(
      (entry) => entry.type === "end" && entry.number === 1,
    );
    expect(end).toMatchObject({
      status: "interrupted",
      reportedModel: "model-one",
    });
  },
  scaled(60_000),
);

test(
  "worktree samples of a redirect are ordered and the cancelled turn excludes replacement edits",
  async () => {
    const git = async (...args: string[]) => {
      const child = Bun.spawn(["git", ...args], {
        cwd: workspace,
        stdout: "ignore",
        stderr: "pipe",
      });
      expect(await child.exited).toBe(0);
    };
    await git("init", "-b", "main");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(workspace, "tracked"), "base\n");
    await git("add", "tracked");
    await git("commit", "-m", "base");
    await useHandoffAgent("edit");
    const { running, id } = await dispatch("work", "--worktree", "redirect");
    expect((await interrupt(id, "next")).status).toBe(0);
    expect((await running.done).status).toBe(0);
    const samples = (
      await readFile(join(state, "worktree-changes", `${id}.ndjson`), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(samples.map((sample) => [sample.seq, sample.turn])).toEqual([
      [1, 1],
      [2, 2],
      [3, null],
    ]);
    expect(samples[0].changes.files).toBe(0);
    expect(samples[1].changes.files).toBe(2);
  },
  scaled(60_000),
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a forced stop whose records cannot be saved returns an error instead of its receipt",
  async () => {
    await scenario([
      { prompt: "work", text: "late", delayMs: 10_000, onCancel: "ignore" },
    ]);
    const { running, id } = await dispatch("work");
    const sessions = join(state, "sessions");
    await chmod(sessions, 0o500);
    try {
      const sent = await interrupt(
        id,
        "redirect",
        "--interrupt-timeout-ms",
        "500",
      );
      expect(sent.status).toBe(1);
      expect(JSON.parse(sent.out)).toMatchObject({
        sessionId: id,
        status: "error",
        code: "outcome_unknown",
      });
      await running.done;
    } finally {
      await chmod(sessions, 0o700);
    }
    expect((await record(id)).status).toBe("running");
  },
  scaled(60_000),
);

test("a receipt lost after transmission stays outcome_unknown when the run then finishes", async () => {
  const id = crypto.randomUUID();
  const path = join(state, "sessions", `${id}.json`);
  const session = {
    id,
    target: "codex",
    cwd: workspace,
    dispatcher: "lead",
    status: "running",
    acpSessionId: "acp-session",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
  };
  await mkdir(join(state, "sessions"), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ session }));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = state;
  let channel: Awaited<ReturnType<typeof openSessionChannel>>;
  try {
    // The runner takes the message, finishes the run and loses the reply.
    channel = await openSessionChannel(id, async () => {
      const finished = { ...session, status: "completed", exitCode: 0 };
      await writeFile(path, JSON.stringify({ session: finished }));
      throw new Error("lost reply");
    });
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
  }
  try {
    const sent = await interrupt(id, "x");
    expect(sent.status).toBe(1);
    expect(JSON.parse(sent.out)).toMatchObject({
      sessionId: id,
      status: "error",
      code: "outcome_unknown",
    });
    expect((await record(id)).status).toBe("completed");
  } finally {
    await channel.close();
  }
});

test("argument errors of an interrupt are one JSON usage line", async () => {
  for (const args of [
    ["--interrupt-timeout-ms"],
    ["--unknown-flag"],
    ["--prompt"],
  ]) {
    const sent = await run([
      "sessions",
      "send",
      "example",
      "--interrupt",
      ...args,
    ]);
    expect(sent.status).toBe(1);
    expect(sent.out.trim().split("\n")).toHaveLength(1);
    const reply = JSON.parse(sent.out);
    expect(sent.err).toBe(`taube: ${reply.message}\n`);
    expect(reply).toMatchObject({
      sessionId: null,
      status: "error",
      code: "usage",
      message: expect.any(String),
    });
  }
});

test(
  "--force admits a caller identified only by the environment on an ownerless run",
  async () => {
    await scenario([
      { prompt: "work", text: "never", delayMs: 10_000 },
      { prompt: `${note}redirect`, text: "redirected" },
    ]);
    const running = start(
      [
        "dispatch",
        "codex",
        "--cwd",
        workspace,
        "--output",
        "json",
        "--prompt",
        "work",
      ],
      null,
    );
    const id = await waitFor(async () => {
      const id: string | undefined = (await json(["sessions", "--all"]))
        .sessions[0]?.id;
      if (!id) return;
      return (await journal(id)).some((entry) => entry.type === "start")
        ? id
        : undefined;
    });
    expect((await record(id)).dispatcher).toBeNull();
    const send = [
      "sessions",
      "send",
      id,
      "--all",
      "--interrupt",
      "--prompt",
      "redirect",
    ];
    const refused = await run(send, null);
    expect(JSON.parse(refused.out)).toMatchObject({
      code: "not_owner",
      message: `Session ${id} has no owning dispatcher. Use --force to interrupt.`,
    });
    const forced = await run([...send, "--force"], null);
    expect(forced.status, forced.out).toBe(0);
    expect(JSON.parse(forced.out)).toMatchObject({
      status: "delivered",
      turn: 2,
    });
    const finished = await running.done;
    expect(finished.status).toBe(0);
    expect(finished.err).toContain("taube: turn 1 interrupted by grok:fixture");
    const end = (await journal(id)).find((entry) => entry.type === "end");
    expect(end.interruptedBy).toMatchObject({
      dispatcher: null,
      caller: { host: "grok", conversationId: "fixture" },
      outcome: "redirected",
    });
  },
  scaled(60_000),
);

test("--exact-turn returns a complete turn when a later journal line is partial", async () => {
  await scenario([{ prompt: "work", text: "done" }]);
  const done = await run([
    "dispatch",
    "codex",
    "--cwd",
    workspace,
    "--output",
    "json",
    "--prompt",
    "work",
  ]);
  const { sessionId } = JSON.parse(done.out);
  const path = join(state, "turns", `${sessionId}.ndjson`);
  await writeFile(path, `${await readFile(path, "utf8")}{"type":"sta`);
  const exact = await run([
    "sessions",
    "wait",
    sessionId,
    "--exact-turn",
    "1",
    "--include-result",
    "--timeout-ms",
    "2000",
  ]);
  expect(exact.status, exact.err).toBe(0);
  expect(JSON.parse(exact.out).sessions[0]).toMatchObject({
    exactTurn: { number: 1, status: "completed", stopReason: "end_turn" },
    result: { turnNumber: 1, text: "done" },
  });
});

test(
  "an error reply to the replacement prompt fails the replacement turn, not the cancelled one",
  async () => {
    await scenario([
      { prompt: "work", text: "never", delayMs: 10_000 },
      { prompt: `${note}next`, error: { code: -32603, message: "boom" } },
    ]);
    const { running, id } = await dispatch("work");
    const sent = await interrupt(id, "next");
    expect(sent.status, sent.out).toBe(0);
    const receipt = JSON.parse(sent.out);
    expect(receipt).toMatchObject({ status: "delivered", turn: 2 });
    expect((await running.done).status).toBe(1);
    const turns = (await json(["sessions", "turns", id])).turns;
    expect(turns).toMatchObject([
      {
        number: 1,
        status: "interrupted",
        stopReason: "cancelled",
        interruptedBy: { messageId: receipt.messageId, outcome: "redirected" },
      },
      { number: 2, messageId: receipt.messageId, status: "failed" },
    ]);
  },
  scaled(60_000),
);
