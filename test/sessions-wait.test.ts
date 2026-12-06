import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startSession } from "../src/sessions.ts";
import { waitForSessions } from "../src/sessions-wait.ts";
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
  const only = await runWait(args);
  expect(only.code).toBe(0);
  const [session] = JSON.parse(only.out).sessions;
  expect(session.finalResponse).toBe("Done.");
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
      expected: { source: "transcript", text: text.text },
    },
    {
      events: [start, text, { ...end, finalResponse: "Done." }],
      expected: { source: "final", text: "Done." },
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
