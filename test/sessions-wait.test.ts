import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionRecord } from "../src/contract.ts";
import { membership, planGroup, registerGroup } from "../src/groups.ts";
import { listSessions, startSession } from "../src/sessions.ts";
import { waitForSessions } from "../src/sessions-wait.ts";
import { conversationSnapshot } from "../src/wait-conversation.ts";
import { detectedCallerEnv, noCaller } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

let home: string;
let previousHome: string | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-wait-"));
  previousHome = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

async function completedRequest(requestId: string, dispatcher: string) {
  const session = await startSession("codex", home, dispatcher, undefined, {
    requestId,
  });
  await session.finish("completed", 0);
  return session.id;
}

function journalPath(id: string) {
  return join(home, "turns", `${id}.ndjson`);
}

test("wait collects siblings and preexisting terminal records in selector order", async () => {
  const done = await startSession("grok", home, "mine");
  const first = await startSession("codex", home, "mine");
  const last = await startSession("claude", home, "mine");
  await mkdir(join(home, "turns"));
  await writeFile(journalPath(done.id), "invalid\n");
  await writeFile(journalPath(last.id), "invalid\n");
  await done.finish("interrupted", 130);
  const waiting = waitForSessions({
    ids: [last.id, done.id, first.id, last.id],
    requestIds: [],
    dispatcher: "mine",
    timeout: "1000",
    includeResponse: true,
  });
  await first.finish("failed", 1);
  expect(
    await Promise.race([waiting, Bun.sleep(30).then(() => "pending")]),
  ).toBe("pending");
  await rm(journalPath(done.id));
  await rm(journalPath(last.id));
  await last.finish("completed", 0);
  expect((await waiting).sessions).toMatchObject([
    { id: last.id, status: "completed", response: null },
    { id: done.id, status: "interrupted", response: null },
    { id: first.id, status: "failed", response: null },
  ]);
});

test("wait handles late scoped registration and deduplicates mixed selectors", async () => {
  const shared = await completedRequest("shared", "mine");
  await completedRequest("late", "other");
  const waiting = waitForSessions({
    ids: [shared],
    requestIds: ["late", "shared", "late"],
    dispatcher: "mine",
    timeout: "1000",
  });
  expect(
    await Promise.race([waiting, Bun.sleep(30).then(() => "pending")]),
  ).toBe("pending");
  const late = await completedRequest("late", "mine");
  expect((await waiting).sessions.map(({ id }) => id)).toEqual([shared, late]);
});

test("wait rejects unknown or out-of-scope positional IDs before waiting for registration", async () => {
  const foreign = await startSession("codex", home, "other");
  for (const id of [foreign.id, crypto.randomUUID()]) {
    await expect(
      waitForSessions({
        ids: [id],
        requestIds: ["late"],
        dispatcher: "mine",
        timeout: "1000",
      }),
    ).rejects.toThrow(`Session ${id} was not found in the selected scope.`);
  }
});

test("wait gives an actionable registration timeout", async () => {
  await expect(
    waitForSessions({
      ids: [],
      requestIds: ["missing"],
      dispatcher: "mine",
      timeout: "100",
    }),
  ).rejects.toThrow(/missing.*register.*mine.*increase --timeout-ms/);
});

test("wait gives an actionable completion timeout across dispatchers", async () => {
  const running = await startSession("codex", home, "other");
  await expect(
    waitForSessions({
      ids: [running.id],
      requestIds: [],
      dispatcher: null,
      timeout: "100",
    }),
  ).rejects.toThrow(
    `waiting for sessions ${running.id} to finish. Check the selectors or increase --timeout-ms.`,
  );
});

async function runWait(
  args: string[],
  callerEnv: NodeJS.ProcessEnv = noCaller,
) {
  const files = await mkdtemp(join(home, "cli-"));
  const stdout = Bun.file(join(files, "stdout"));
  const stderr = Bun.file(join(files, "stderr"));
  const child = Bun.spawn(
    [
      Bun.which("node") ?? "node",
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      resolve(import.meta.dir, "../src/cli.ts"),
      "sessions",
      "wait",
      ...args,
    ],
    {
      env: {
        ...process.env,
        TAUBE_DISPATCHER: "mine",
        ...callerEnv,
      },
      timeout: scaled(10_000),
      killSignal: "SIGKILL",
      stdout,
      stderr,
    },
  );
  const code = await child.exited;
  return { code, out: await stdout.text(), err: await stderr.text() };
}

test("wait selects session IDs and request IDs by the recorded caller", async () => {
  const caller = {
    source: "provided" as const,
    host: "claude",
    conversationId: "fixture-owner",
  };
  const own = await startSession("codex", home, "project", undefined, {
    caller,
    requestId: "review",
  });
  const foreign = await completedRequest("review", "mine");
  await own.finish("completed", 0);

  const pair = [
    "--caller-harness",
    caller.host,
    "--caller-session-id",
    caller.conversationId,
  ];
  const [byId, byRequest, excluded] = await Promise.all([
    runWait([own.id, ...pair]),
    runWait(["--request-id", "review", ...pair]),
    runWait([foreign, ...pair]),
  ]);
  expect(byId).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(byId.out).sessions).toMatchObject([{ id: own.id }]);
  expect(byRequest).toEqual(byId);
  expect(excluded).toMatchObject({ code: 1, out: "" });
  expect(excluded.err).toContain("not found in the selected scope");

  const conflicts = await Promise.all(
    [[own.id], ["--request-id", "review"]].flatMap((selector) =>
      [["--mine"], ["--all"], ["--dispatcher", "project"]].map((scope) =>
        runWait([...selector, ...pair, ...scope]),
      ),
    ),
  );
  for (const result of conflicts) {
    expect(result).toEqual({
      code: 1,
      out: "",
      err: "taube: Choose one scope: the caller pair, --mine, --dispatcher ID or --all.\n",
    });
  }
});

test("the CLI prints one JSON result and reports scope, selector and timeout errors", async () => {
  const done = await completedRequest("ready", "mine");
  const [success, conflict, empty, unknown, invalidTimeout, timedOut] =
    await Promise.all([
      runWait([done, "--request-id", "ready", "--mine"]),
      runWait([done, "--mine", "--all"]),
      runWait(["--all"]),
      runWait(["--request-id", "missing", "--all"]),
      runWait([done, "--timeout-ms", "1.5"]),
      runWait(["--request-id", "missing", "--timeout-ms", "100"]),
    ]);
  expect({ code: success.code, err: success.err }).toEqual({
    code: 0,
    err: "",
  });
  expect(success.out.trimEnd().split("\n")).toHaveLength(1);
  expect(Object.keys(JSON.parse(success.out))).toEqual(["sessions"]);
  expect(JSON.parse(success.out)).toMatchObject({
    sessions: [{ id: done, status: "completed" }],
  });
  expect(JSON.parse(success.out).sessions[0]).not.toHaveProperty("response");
  for (const [result, message] of [
    [conflict, /Choose one of/],
    [empty, /Provide a Taube session ID or --request-id/],
    [unknown, /missing.*Use --dispatcher ID or --mine/],
    [invalidTimeout, /positive integer/],
    [timedOut, /Timed out.*missing/],
  ] as const) {
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toMatch(message);
  }
});

test("simultaneous waits return only the latest response for each exact scoped match", async () => {
  const latest = await completedRequest("shared", "mine");
  const foreign = await completedRequest("shared", "other");
  const unselected = await completedRequest("unselected", "mine");
  const empty = await completedRequest("empty", "mine");
  const legacy = await completedRequest("legacy", "mine");
  const noTurns = await completedRequest("no-turns", "mine");
  const start = (number: number) => ({
    type: "start",
    number,
    startedAt: "now",
    prompt: "private prompt",
  });
  const end = (number: number) => ({
    type: "end",
    number,
    finishedAt: "later",
    status: "completed",
    stopReason: null,
  });
  const reply = (number: number, text: string) => ({
    type: "text",
    number,
    text,
  });
  await mkdir(join(home, "turns"));
  const writeJournal = (id: string, ...records: unknown[]) =>
    writeFile(
      journalPath(id),
      records.map((record) => `${JSON.stringify(record)}\n`).join(""),
    );
  await Promise.all([
    writeJournal(
      latest,
      start(1),
      reply(1, "old reply"),
      end(1),
      start(2),
      reply(2, "  latest"),
      reply(2, " 🌱\n"),
      end(2),
      { type: "queued", messageId: crypto.randomUUID() },
    ),
    writeJournal(empty, start(1), end(1)),
    writeJournal(noTurns),
    writeFile(journalPath(foreign), "invalid\n"),
    writeFile(journalPath(unselected), "invalid\n"),
  ]);
  const args = [empty, legacy, noTurns, "--request-id", "shared", "--mine"];
  const optedIn = [...args, "--include-response"];
  const [plain, first, second, wrongScope, help] = await Promise.all([
    runWait(args),
    runWait(optedIn),
    runWait(optedIn),
    runWait([latest, "--dispatcher", "other", "--include-response"]),
    runWait(["--help"]),
  ]);
  expect(help.code).toBe(0);
  expect(help.out).toContain("--dispatcher");
  expect(help.out).toContain("--exact");
  expect(help.out).not.toMatch(/\bdispatch\b/i);
  expect(help.out).toContain("--any");
  expect(help.out).toContain("--include-response");
  expect(wrongScope).toMatchObject({ code: 1, out: "" });
  expect(wrongScope.err).toContain("selected scope");
  expect(plain.code).toBe(0);
  expect(first).toMatchObject({ code: 0, err: "" });
  expect(second).toEqual(first);
  const base = JSON.parse(plain.out).sessions;
  expect(base.map(({ id }: { id: string }) => id)).toEqual([
    empty,
    legacy,
    noTurns,
    latest,
  ]);
  const responses = ["", null, null, "  latest 🌱\n"];
  expect(JSON.parse(first.out)).toEqual({
    sessions: base.map((session: object, index: number) => ({
      ...session,
      response: responses[index],
    })),
  });
  expect(first.out).not.toContain("private prompt");
  expect(first.out).not.toContain("old reply");
});

test("--any reports every selected terminal session and each pending selector once", async () => {
  const completed = await completedRequest("ready", "mine");
  const failed = await startSession("grok", home, "mine", undefined, {
    requestId: "failed",
  });
  const interrupted = await startSession("claude", home, "mine");
  const running = await startSession("codex", home, "mine", undefined, {
    requestId: "busy",
  });
  const sibling = await startSession("codex", home, "mine", undefined, {
    requestId: "sibling",
  });
  await failed.finish("failed", 1);
  await interrupted.finish("interrupted", 130);
  await completedRequest("other scope", "other");
  await completedRequest("unselected", "mine");
  await mkdir(join(home, "turns"));
  await writeFile(journalPath(running.id), "invalid\n");
  await writeFile(
    journalPath(completed),
    '{"type":"start","number":1,"startedAt":"now","prompt":"job"}\n{"type":"text","number":1,"text":"done"}\n',
  );

  const requestIds = [
    "late",
    "failed",
    "busy",
    "other scope",
    "sibling",
    "ready",
    "late",
  ];
  const args = [
    "--any",
    running.id,
    interrupted.id,
    completed,
    interrupted.id,
    ...requestIds.flatMap((name) => ["--request-id", name]),
    "--mine",
    "--timeout-ms",
    "60000",
  ];
  const plain = await runWait(args);
  expect(plain).toMatchObject({ code: 0, err: "" });
  const { sessions, ...pending } = JSON.parse(plain.out);
  expect(sessions.map(({ id }: { id: string }) => id)).toEqual([
    interrupted.id,
    completed,
    failed.id,
  ]);
  expect(pending).toEqual({
    pendingSessionIds: [running.id, sibling.id],
    pendingRequestIds: ["late", "other scope"],
    pendingRequests: [
      { sessionId: running.id, requestId: "busy", label: null },
      { sessionId: sibling.id, requestId: "sibling", label: null },
    ],
  });
  for (const session of sessions)
    expect(session).not.toHaveProperty("response");
  const withResponses = await runWait([...args, "--include-response"]);
  expect(withResponses).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(withResponses.out)).toEqual({
    sessions: sessions.map((session: { id: string }) => ({
      ...session,
      response: session.id === completed ? "done" : null,
    })),
    ...pending,
  });
});

test("--any waits through running and unregistered selections for a scoped completion", async () => {
  const running = await startSession("codex", home, "mine");
  await completedRequest("late", "other");
  const waiting = runWait([
    "--any",
    running.id,
    "--request-id",
    "late",
    "--dispatcher",
    "mine",
  ]);
  expect(
    await Promise.race([waiting, Bun.sleep(200).then(() => "pending")]),
  ).toBe("pending");
  const late = await completedRequest("late", "mine");
  const result = await waiting;
  expect(result).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(result.out)).toEqual({
    sessions: [expect.objectContaining({ id: late, status: "completed" })],
    pendingSessionIds: [running.id],
    pendingRequestIds: [],
    pendingRequests: [{ sessionId: running.id, requestId: null, label: null }],
  });
});

test("--any validates every selector before returning a ready session", async () => {
  const done = await completedRequest("shared", "mine");
  const foreign = await completedRequest("shared", "other");
  const cases: [string[], RegExp][] = [
    [[foreign, "--mine"], /not found in the selected scope/],
    [[crypto.randomUUID(), "--all"], /not found in the selected scope/],
    [
      ["--request-id", "missing", "--all"],
      /missing.*Use --dispatcher ID or --mine/,
    ],
    [["--request-id", "shared", "--all"], /shared is ambiguous/],
    [["--timeout-ms", "0"], /positive integer/],
    [["--mine", "--all"], /Choose one of/],
  ];
  await Promise.all(
    cases.map(async ([args, error]) => {
      const result = await runWait(["--any", done, ...args]);
      expect(result).toMatchObject({ code: 1, out: "" });
      expect(result.err).toMatch(error);
    }),
  );
  const allDone = await runWait(["--any", foreign, done, "--all"]);
  expect(allDone).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(allDone.out)).toEqual({
    sessions: [
      expect.objectContaining({ id: foreign }),
      expect.objectContaining({ id: done }),
    ],
    pendingSessionIds: [],
    pendingRequestIds: [],
    pendingRequests: [],
  });
});

test.each([null, "selected"])(
  "--any keeps the first request name across follow-up, UUID and alias selection with selected label %s",
  async (label) => {
    const caller = {
      source: "detected",
      host: "grok",
      conversationId: "fixture",
    } as const;
    const root = await startSession("codex", home, "mine", undefined, {
      requestId: "review",
      requestIdScope: "caller-project",
      caller,
      dispatcherProject: resolve(import.meta.dir, ".."),
    });
    await root.attach("conversation");
    await root.finish("completed", 0);
    const group = { id: "batch", index: 1, label: "worker", size: 2 };
    const parent = await startSession("codex", home, "mine", undefined, {
      requestId: "batch.worker",
      resumedFromSessionId: root.id,
      caller,
      dispatcherProject: resolve(import.meta.dir, ".."),
      group,
    });
    await parent.attach("conversation");
    await parent.finish("completed", 0);
    const child = await startSession("codex", home, "mine", undefined, {
      requestId: "follow-up",
      resumedFromSessionId: parent.id,
      caller,
      dispatcherProject: resolve(import.meta.dir, ".."),
      group: label ? { ...group, label } : undefined,
    });
    await completedRequest("ready", "mine");
    const result = await runWait(
      [
        "--any",
        child.id,
        "--alias",
        "review",
        "--request-id",
        "ready",
        "--request-id",
        "batch.worker",
        "--request-id",
        "follow-up",
      ],
      detectedCallerEnv,
    );
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      pendingSessionIds: [child.id],
      pendingRequests: [
        {
          sessionId: child.id,
          requestId: "batch.worker",
          label: label ?? "worker",
        },
      ],
    });
  },
);

test("--any and --until-question preserve selector pending semantics", async () => {
  const asking = await startSession("codex", home, "mine");
  await asking.setQuestions([], true, 0);
  const claim = planGroup(["codex,label=worker", "codex"], "mine", "batch");
  const running = await startSession("codex", home, "mine", undefined, {
    requestId: "stored-name",
    group: membership(claim, claim.members[0]),
  });
  const args = [
    "--until-question",
    asking.id,
    running.id,
    "--request-id",
    "late",
  ];
  const [any, all] = await Promise.all([
    runWait(["--any", ...args]),
    runWait(args),
  ]);
  expect(any).toMatchObject({ code: 0, err: "" });
  expect(all).toMatchObject({ code: 0, err: "" });
  const expected = {
    sessions: [
      expect.objectContaining({ id: asking.id, questionPending: true }),
    ],
    pendingSessionIds: [running.id],
    pendingRequestIds: ["late"],
  };
  expect(JSON.parse(all.out)).toEqual(expected);
  expect(JSON.parse(any.out)).toEqual({
    ...expected,
    pendingRequests: [
      { sessionId: running.id, requestId: null, label: "worker" },
    ],
  });
});

test("group --any retains claim IDs, request names and question semantics during registration", async () => {
  const claim = planGroup(
    ["codex,label=ask", "codex,label=late"],
    "mine",
    "batch",
  );
  const [first, late] = claim.members;
  await registerGroup(claim, async () => {
    const asking = await startSession("codex", home, "mine", first.sessionId, {
      requestId: first.requestId,
      group: membership(claim, first),
    });
    await asking.setQuestions([], true, 0);
    const args = [
      "--group",
      "batch",
      "--until-question",
      "--timeout-ms",
      "5000",
    ];
    const [any, all] = await Promise.all([
      runWait(["--any", ...args]),
      runWait(args),
    ]);
    expect(any).toMatchObject({ code: 0, err: "" });
    expect(all).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(any.out)).toMatchObject({
      sessions: [{ id: asking.id, questionPending: true }],
      pendingSessionIds: [asking.id, late.sessionId],
      pendingRequestIds: [],
      pendingRequests: [
        { sessionId: asking.id, requestId: "batch.ask", label: "ask" },
        { sessionId: late.sessionId, requestId: "batch.late", label: "late" },
      ],
    });
    expect(JSON.parse(all.out)).not.toHaveProperty("pendingRequests");
    await asking.finish("completed", 0);
  });
  const done = await runWait(["--group", "batch", "--any"]);
  expect(done).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(done.out)).toMatchObject({
    pendingSessionIds: [],
    pendingRequestIds: [],
    pendingRequests: [],
  });
});

test("--any times out with the pending selectors when none have finished", async () => {
  const running = await startSession("codex", home, "mine");
  const registration = 'request IDs "late" to register with dispatcher "mine"';
  const completion = `sessions ${running.id} to finish`;
  const cases: [string[], string][] = [
    [[running.id], completion],
    [["--request-id", "late"], registration],
    [[running.id, "--request-id", "late"], `${registration} and ${completion}`],
  ];
  await Promise.all(
    cases.map(async ([selectors, pending]) => {
      const result = await runWait([
        "--any",
        ...selectors,
        "--timeout-ms",
        "100",
      ]);
      expect(result).toEqual({
        code: 1,
        out: "",
        err: `taube: Timed out after 100 ms waiting for ${pending}. Check the selectors or increase --timeout-ms.\n`,
      });
    }),
  );
});

test("journal errors fail only opted-in waits and produce no partial JSON", async () => {
  const bad = await completedRequest("bad", "mine");
  const legacy = await completedRequest("legacy", "mine");
  const args = [legacy, bad, "--mine"];
  await mkdir(join(home, "turns"));
  for (const contents of ["private malformed record\n", '{"type":']) {
    await writeFile(journalPath(bad), contents);
    expect(await runWait([...args, "--include-response"])).toEqual({
      code: 1,
      out: "",
      err: "taube: Invalid record in the selected turn journal.\n",
    });
  }
  await rm(journalPath(bad));
  await mkdir(journalPath(bad));
  expect(await runWait([...args, "--include-response"])).toEqual({
    code: 1,
    out: "",
    err: "taube: The selected turn journal must be a regular file.\n",
  });
  expect(await runWait(args)).toMatchObject({ code: 0, err: "" });
});

test("wait can return the final message independently of the full response", async () => {
  const id = await completedRequest("result", "mine");
  await mkdir(join(home, "turns"));
  const events = [
    { type: "start", number: 1, startedAt: "now", prompt: "Review" },
    { type: "text", number: 1, text: "Working. " },
    { type: "text", number: 1, text: "Done." },
    {
      type: "end",
      number: 1,
      finishedAt: "later",
      status: "completed",
      stopReason: "end_turn",
      finalResponse: "Done.",
    },
  ];
  await writeFile(
    journalPath(id),
    `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
  );
  const args = [
    id,
    "--any",
    "--dispatcher",
    "mine",
    "--include-final-response",
  ];
  const path = join(home, "answer.md");
  await writeFile(path, "old contents", { mode: 0o644 });
  const only = await runWait([...args, "--result-file", path]);
  expect(only.code).toBe(0);
  const [session] = JSON.parse(only.out).sessions;
  expect(session.finalResponse).toBe("Done.");
  expect(session.resultFileSource).toBe("final");
  expect(await Bun.file(path).text()).toBe("Done.");
  expect((await Bun.file(path).stat()).mode & 0o777).toBe(0o600);
  expect(session).not.toHaveProperty("response");
  const both = await runWait([...args, "--include-response"]);
  expect(JSON.parse(both.out).sessions[0]).toMatchObject({
    finalResponse: "Done.",
    response: "Working. Done.",
  });
  const legacy = await completedRequest("legacy-result", "mine");
  expect(
    JSON.parse(
      (
        await runWait([
          legacy,
          "--dispatcher",
          "mine",
          "--include-final-response",
        ])
      ).out,
    ).sessions[0].finalResponse,
  ).toBeNull();
});

test("--include-result returns the best completed text with its origin", async () => {
  const id = await completedRequest("result", "mine");
  const args = [id, "--mine", "--include-result"];
  await mkdir(join(home, "turns"));
  const start = {
    type: "start",
    number: 1,
    startedAt: "now",
    prompt: "Review",
  };
  const text = { type: "text", number: 1, text: "Working. Done." };
  const end = {
    type: "end",
    number: 1,
    finishedAt: "later",
    status: "completed",
    stopReason: "end_turn",
  };
  const examples = [
    { events: [], expected: null },
    { events: [start, text], expected: null },
    {
      events: [start, text, end],
      expected: { turnNumber: 1, source: "transcript", text: text.text },
    },
    {
      events: [start, text, { ...end, finalResponse: "Done." }],
      expected: { turnNumber: 1, source: "final", text: "Done." },
    },
  ];
  for (const { events, expected } of examples) {
    await writeFile(
      journalPath(id),
      events.map((event) => `${JSON.stringify(event)}\n`).join(""),
    );
    const reply = await runWait(args);
    expect(reply.code).toBe(0);
    const [session] = JSON.parse(reply.out).sessions;
    expect(session.result).toEqual(expected);
    expect(session.turnNumber).toBe(events.length ? 1 : null);
    expect(session).not.toHaveProperty("followedFrom");
    expect(session).not.toHaveProperty("response");
    expect(session).not.toHaveProperty("finalResponse");
  }
});

test("--include-result keeps failed sessions visible without reading partial journals", async () => {
  const failed = await startSession("grok", home, "mine");
  await failed.finish("failed", 1);
  await mkdir(join(home, "turns"));
  await writeFile(journalPath(failed.id), "unfinished");
  const reply = await runWait([failed.id, "--mine", "--include-result"]);
  expect(reply.code).toBe(0);
  expect(JSON.parse(reply.out).sessions[0]).toMatchObject({
    status: "failed",
    exitCode: 1,
    result: null,
  });
});

test("wait selects an alias and diagnoses a mistaken request ID before registration", async () => {
  const alias = await startSession("codex", home, "alias-owner", undefined, {
    requestId: "review",
    requestIdScope: "caller-project",
    caller: { source: "detected", host: "grok", conversationId: "fixture" },
    dispatcherProject: resolve(import.meta.dir, ".."),
  });
  await alias.finish("completed", 0);

  const [selected, mistaken] = await Promise.all([
    runWait(["--alias", "review", "--alias", "review"], detectedCallerEnv),
    runWait(["--request-id", "review"], detectedCallerEnv),
  ]);
  expect(selected).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(selected.out).sessions).toMatchObject([{ id: alias.id }]);
  expect(mistaken).toMatchObject({ code: 1, out: "" });
  expect(mistaken.err).toContain('Use --alias "review"');

  const request = await completedRequest("review", "mine");
  const named = await runWait(["--request-id", "review"], detectedCallerEnv);
  expect(named.code).toBe(0);
  expect(JSON.parse(named.out).sessions).toMatchObject([{ id: request }]);
});

test.each([
  ["--dispatcher", ["--dispatcher", "claude:fallback"]],
  ["--mine", ["--mine"]],
] as const)(
  "alias-only wait accepts caller fallback with %s",
  async (_option, scope) => {
    const alias = await startSession(
      "codex",
      home,
      "claude:fallback",
      undefined,
      {
        requestId: "review",
        requestIdScope: "caller-project",
        caller: {
          source: "provided",
          host: "claude",
          conversationId: "fallback",
        },
        dispatcherProject: resolve(import.meta.dir, ".."),
      },
    );
    await alias.finish("completed", 0);

    const result = await runWait(
      [
        "--alias",
        "review",
        "--caller-harness",
        "claude",
        "--caller-session-id",
        "fallback",
        ...scope,
      ],
      { ...noCaller, TAUBE_DISPATCHER: undefined },
    );
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(result.out).sessions).toMatchObject([{ id: alias.id }]);
  },
);

test("wait follows a loading child until its result, while --exact returns the parent", async () => {
  const root = await startSession("codex", home, "mine");
  await root.attach("conversation");
  await root.finish("completed", 0);
  const parent = root.id;
  const child = await startSession("codex", home, "mine", undefined, {
    resumedFromSessionId: parent,
  });
  const waiting = runWait([parent, "--include-result"]);
  const exact = await runWait([parent, "--exact"]);
  expect(JSON.parse(exact.out).sessions[0].id).toBe(parent);
  expect(
    await Promise.race([waiting, Bun.sleep(50).then(() => "pending")]),
  ).toBe("pending");
  await child.attach("conversation");
  await mkdir(join(home, "turns"));
  await writeFile(
    journalPath(child.id),
    [
      { type: "start", number: 1, startedAt: "now", prompt: "child" },
      { type: "text", number: 1, text: "new reply" },
      {
        type: "end",
        number: 1,
        finishedAt: "later",
        status: "completed",
        stopReason: "end_turn",
      },
    ]
      .map((e) => `${JSON.stringify(e)}\n`)
      .join(""),
  );
  await child.finish("completed", 0);
  expect(JSON.parse((await waiting).out).sessions).toMatchObject([
    {
      id: child.id,
      followedFrom: parent,
      turnNumber: 1,
      result: { turnNumber: 1, text: "new reply" },
    },
  ]);
});

test("failed loads yield to attached sibling retries by ID and request ID, even after pruning", async () => {
  const parent = await startSession("codex", home, "mine");
  await parent.attach("acp");
  await parent.finish("completed", 0);
  const options = { resumedFromSessionId: parent.id };
  const failed = await startSession("codex", home, "mine", undefined, {
    ...options,
    requestId: "failed",
  });
  await failed.finish("failed", 1);
  const failure = await runWait([parent.id, "--include-result"]);
  expect(JSON.parse(failure.out).sessions).toMatchObject([
    {
      id: failed.id,
      status: "failed",
      turnNumber: null,
      result: null,
      followedFrom: parent.id,
    },
  ]);
  const retry = await startSession("codex", home, "mine", undefined, options);
  await retry.attach("acp");
  await retry.finish("completed", 0);
  const checkRetry = async () => {
    for (const selector of [[failed.id], ["--request-id", "failed"]]) {
      const result = await runWait(selector);
      expect(JSON.parse(result.out).sessions).toMatchObject([
        { id: retry.id, followedFrom: failed.id },
      ]);
    }
  };
  await checkRetry();
  await rm(join(home, "sessions", `${parent.id}.json`));
  await checkRetry();
  const foreign = await startSession("grok", home, "other", undefined, options);
  await foreign.finish("failed", 1);
  expect((await runWait([failed.id])).err).toBe(
    "taube: The conversation history is incomplete. Use --exact.\n",
  );
});

test("wait checks the selected child under dispatcher, caller and all scopes", async () => {
  const caller = {
    host: "claude",
    conversationId: "owner",
    source: "provided",
  } as const;
  const pair = ["--caller-harness", "claude", "--caller-session-id", "owner"];
  const parent = await startSession("codex", home, "mine", undefined, {
    caller,
  });
  await parent.finish("completed", 0);
  const child = await startSession("codex", home, "other", undefined, {
    caller,
    resumedFromSessionId: parent.id,
  });
  await child.finish("completed", 0);
  const error =
    "taube: A newer continuation exists outside the selected scope. Use a wider scope or --exact.\n";
  expect((await runWait([parent.id, "--mine"])).err).toBe(error);
  for (const scope of [pair, ["--all"]]) {
    expect(
      JSON.parse((await runWait([parent.id, ...scope])).out).sessions[0].id,
    ).toBe(child.id);
  }
  const grandchild = await startSession("codex", home, "other", undefined, {
    resumedFromSessionId: child.id,
  });
  await grandchild.finish("completed", 0);
  expect((await runWait([parent.id, ...pair])).err).toBe(error);
});

test("alias wait follows a child created during the wait", async () => {
  const scope = {
    caller: {
      source: "detected",
      host: "grok",
      conversationId: "fixture",
    } as const,
    dispatcherProject: resolve(import.meta.dir, ".."),
  };
  const alias = await startSession("codex", home, "mine", undefined, {
    ...scope,
    requestId: "review",
    requestIdScope: "caller-project",
  });
  const waiting = runWait(["--alias", "review"], detectedCallerEnv);
  expect(
    await Promise.race([waiting, Bun.sleep(250).then(() => "pending")]),
  ).toBe("pending");
  const child = await startSession("codex", home, "mine", undefined, {
    ...scope,
    resumedFromSessionId: alias.id,
  });
  await alias.finish("completed", 0);
  await child.finish("completed", 0);
  expect(JSON.parse((await waiting).out).sessions).toMatchObject([
    { id: child.id, followedFrom: alias.id },
  ]);
});

test("conversation steps validate links and rank children by attachment, time and ID", async () => {
  await completedRequest("parent", "mine");
  const [record] = await listSessions();
  const parent = { ...record, acpSessionId: "acp", targetId: "canonical" };
  const attached = {
    ...parent,
    target: "alias",
    targetId: undefined,
    id: "attached",
    resumedFromSessionId: parent.id,
  };
  const failed = {
    ...attached,
    id: "failed",
    acpSessionId: null,
    status: "failed" as const,
  };
  const loading = { ...failed, id: "loading", status: "running" as const };
  const latest = (children: SessionRecord[]) =>
    conversationSnapshot(
      [parent, ...children],
      new Map([["alias", "canonical"]]),
    ).latest(parent, () => true).id;
  const records = [attached, failed, loading];
  expect(latest(records)).toBe("loading");
  expect(latest([attached, failed])).toBe("attached");
  expect(latest([attached, { ...attached, id: "z" }])).toBe("z");
  expect(latest([attached, { ...attached, id: "a", startedAt: "2099" }])).toBe(
    "a",
  );
  expect(
    latest([
      { ...attached, acpSessionId: "other" },
      { ...attached, targetId: "other" },
    ]),
  ).toBe(parent.id);
});

test("conversation steps reject a resume cycle", async () => {
  await completedRequest("cycle", "mine");
  const [record] = await listSessions();
  const first = { ...record, id: "first", resumedFromSessionId: "second" };
  const second = { ...record, id: "second", resumedFromSessionId: "first" };
  expect(() =>
    conversationSnapshot([first, second], new Map()).latest(first, () => true),
  ).toThrow("Cannot identify the latest run of this conversation.");
});

test("wait assigns safe distinct result paths to returned sessions with --any", async () => {
  const unsafe = await completedRequest("../escape", "mine");
  const collision = await completedRequest(unsafe.toUpperCase(), "mine");
  const chained = await completedRequest(collision, "mine");
  const duplicate = await completedRequest("Pair", "mine");
  const other = await completedRequest("pair", "mine");
  const group = await completedRequest("cmp.1-codex", "mine");
  const long = await completedRequest("a".repeat(129), "mine");
  const ids = [unsafe, collision, chained, duplicate, other, group, long];
  const pending = await startSession("grok", home, "mine");
  const dir = join(home, "answers");
  await mkdir(join(home, "turns"));
  for (const id of ids) {
    const events = [
      { type: "start", number: 1, startedAt: "now", prompt: "p" },
      { type: "text", number: 1, text: id },
    ];
    await writeFile(
      journalPath(id),
      events.map((e) => `${JSON.stringify(e)}\n`).join(""),
    );
  }
  const rejected = await runWait([
    ...ids,
    pending.id,
    "--any",
    "--mine",
    "--result-file",
    dir,
  ]);
  expect(rejected).toEqual({
    code: 1,
    out: "",
    err: "taube: Use --result-dir with several sessions.\n",
  });
  const result = await runWait([
    ...ids,
    pending.id,
    "--any",
    "--mine",
    "--result-dir",
    dir,
  ]);
  await pending.finish("completed", 0);
  expect(result.code, result.err).toBe(0);
  const entries = JSON.parse(result.out).sessions;
  expect(entries.length).toBe(ids.length);
  for (const [i, name] of [
    unsafe,
    collision,
    chained,
    duplicate,
    other,
    "cmp.1-codex",
    "a".repeat(129),
  ].entries()) {
    const path = join(dir, `${name}.md`);
    expect(entries[i]).toMatchObject({
      resultFile: path,
      resultFileSource: "transcript",
    });
    expect(await Bun.file(path).text()).toBe(ids[i]);
    expect((await Bun.file(path).stat()).mode & 0o777).toBe(0o600);
  }
  const failure = await runWait([
    group,
    "--mine",
    "--any",
    "--result-file",
    dir,
  ]);
  expect(failure.code).toBe(1);
  const failedResult = JSON.parse(failure.out);
  expect(failedResult).not.toHaveProperty("pendingRequests");
  const [entry] = failedResult.sessions;
  expect(entry.resultFile).toBeNull();
  expect(failure.err).toBe(
    `taube: could not write result file ${dir}: ${entry.resultFileError}\n`,
  );
});

test("wait validates its selectors and timeout before reading sessions", async () => {
  const wait = (options: Partial<Parameters<typeof waitForSessions>[0]>) =>
    waitForSessions({
      ids: [],
      requestIds: [],
      dispatcher: "mine",
      ...options,
    });
  await expect(wait({})).rejects.toThrow(
    "Provide a Taube session ID or --request-id NAME or --alias NAME.",
  );
  await expect(wait({ resultFile: join(home, "out") })).rejects.toThrow(
    "Use --result-dir with several sessions.",
  );
  await expect(wait({ ids: [" "] })).rejects.toThrow(
    "Taube session IDs must be non-empty.",
  );
  await expect(wait({ requestIds: [""] })).rejects.toThrow(
    "--request-id needs a non-empty name.",
  );
  for (const timeout of ["0", "1.5", "2147483648"])
    await expect(wait({ ids: ["x"], timeout })).rejects.toThrow(
      "--timeout-ms must be a positive integer up to 2147483647.",
    );
});

test("a missing request ID fails at once without a dispatcher or with a caller scope", async () => {
  const missing: string[] = [];
  await expect(
    waitForSessions({
      ids: [],
      requestIds: ["missing"],
      dispatcher: null,
      timeout: "1000",
      onMissingRequest: async (_sessions, name) => {
        missing.push(name);
      },
    }),
  ).rejects.toThrow(
    'Request ID "missing" was not found. Use --dispatcher ID or --mine to wait for registration.',
  );
  expect(missing).toEqual(["missing"]);
  await expect(
    waitForSessions({
      ids: [],
      requestIds: ["missing"],
      dispatcher: "mine",
      matchesCaller: () => true,
      timeout: "1000",
    }),
  ).rejects.toThrow(
    'Request ID "missing" was not found in the selected scope.',
  );
});

test("--any correlates two explicit request selectors", async () => {
  const done = await completedRequest("A", "mine");
  const running = await startSession("codex", home, "mine", undefined, {
    requestId: "B",
  });
  const result = await runWait([
    "--any",
    "--request-id",
    "A",
    "--request-id",
    "B",
  ]);
  expect(result).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(result.out)).toMatchObject({
    sessions: [{ id: done, status: "completed" }],
    pendingSessionIds: [running.id],
    pendingRequestIds: [],
    pendingRequests: [{ sessionId: running.id, requestId: "B", label: null }],
  });
});
