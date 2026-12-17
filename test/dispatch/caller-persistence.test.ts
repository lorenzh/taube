import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { persistOrphan } from "../../src/sessions.ts";
import { readCallerEvents } from "../../src/turn-history.ts";
import { scaled, useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

const hook = resolve(
  import.meta.dir,
  "../fixtures/caller-persistence-hooks.mjs",
);
const sessions = resolve(import.meta.dir, "../../src/sessions.ts");
const journal = resolve(import.meta.dir, "../../src/turn-journal.ts");
const writer = `
import { randomUUID } from "node:crypto";
import { startSession } from ${JSON.stringify(sessions)};
import { openTurnJournal } from ${JSON.stringify(journal)};
const record = await startSession("codex", process.cwd(), null);
const file = await openTurnJournal(record.id);
const at = new Date().toISOString();
const id = randomUUID();
const receiptId = randomUUID();
const question = { id, at, kind: "text", context: "context", finding: "finding", question: "Proceed?",
  recommendation: { text:"yes", why:"ready" }, options: [], attachments: [],
  sessionContext: { brief: "brief" }, allowOther:false, canContinue:false };
await file.start("opening");
await record.initializeCallerState();
const seq = await file.admitQuestion(question, 1);
await record.setQuestions([{question}], true, seq);
const answer = { questionId:id, at, receiptId, delivery:"tool_result",
  answerer:"caller", autoApplied:false, text:"yes", attachments:[] };
process.env.CALLER_FAULT_ARMED = "1";
try {
  const sequence = await file.answerToolResult(answer, 1);
  await record.setQuestions([{question,answer}], false, sequence);
  throw new Error("expected injected fault");
} catch (error) {
  if (error.code !== "EIO") throw error;
  console.log(JSON.stringify({id: record.id, questionId:id, receiptId}));
} finally {
  process.exitCode = 0;
}
`;

const terminatedWithOpenQuestion =
  writer.slice(0, writer.indexOf("const answer =")) +
  `
  await file.close("interrupted");
  await record.finish("interrupted", 130);
  console.log(JSON.stringify({ id: record.id, questionId: id }));
`;

async function faultProcess(
  home: string,
  source: string,
  boundary?: string,
  side?: string,
) {
  const child = Bun.spawn(
    [
      Bun.which("node") ?? "node",
      "--import",
      hook,
      "--input-type=module",
      "-e",
      source,
    ],
    {
      env: {
        ...process.env,
        LOSOFT_TAUBE_HOME: home,
        CALLER_FAULT_AT: boundary,
        CALLER_FAULT_SIDE: side,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, error).toBe(0);
  return JSON.parse(output);
}

const boundaries = [
  "journal-append",
  "journal-sync",
  "projection-write",
  "projection-sync",
  "projection-rename",
  "directory-sync",
] as const;
test
  .skipIf(process.platform !== "linux")
  .each(
    boundaries.flatMap((boundary) =>
      ["before", "after"].map((side) => ({ boundary, side })),
    ),
  )("caller persistence fault: $side $boundary", async ({ boundary, side }) => {
  const home = await mkdtemp(join(tmpdir(), "taube-caller-fault-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const { id, receiptId, questionId } = await faultProcess(
      home,
      writer,
      boundary,
      side,
    );
    const path = join(home, "sessions", `${id}.json`);
    const before = JSON.parse(await readFile(path, "utf8")).session;
    const renamed =
      boundary === "directory-sync" ||
      (boundary === "projection-rename" && side === "after");
    expect(before.eventWatermark).toBe(renamed ? 2 : 1);
    expect(
      (await readdir(join(home, "sessions"))).filter((name) =>
        name.endsWith(".tmp"),
      ),
    ).toEqual([]);
    const recovered = await persistOrphan(path, id);
    expect(recovered).toMatchObject({
      eventWatermark: 2,
      status: "interrupted",
    });
    expect(recovered?.questionPending).toBeUndefined();
    const absent = boundary === "journal-append" && side === "before";
    expect(recovered?.questions?.[0].answer?.receiptId).toBe(
      absent ? undefined : receiptId,
    );
    expect(await persistOrphan(path, id)).toEqual(recovered);
    const events = await readCallerEvents(id, 2);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      type: absent ? "question_closed" : "question_answered",
      seq: 2,
      questionId,
    });
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test
  .skipIf(process.platform !== "linux")
  .each(
    boundaries.flatMap((boundary) =>
      ["before", "after"].map((side) => ({ boundary, side })),
    ),
  )(
  "orphan closure persistence fault: $side $boundary",
  async ({ boundary, side }) => {
    const home = await mkdtemp(join(tmpdir(), "taube-closure-fault-"));
    const previous = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    try {
      const { id, questionId } = await faultProcess(
        home,
        terminatedWithOpenQuestion,
      );
      const path = join(home, "sessions", `${id}.json`);
      const terminal = JSON.parse(await readFile(path, "utf8")).session;
      const recover = `
      import { persistOrphan } from ${JSON.stringify(sessions)};
      process.env.CALLER_FAULT_ARMED = "1";
      try {
        await persistOrphan(${JSON.stringify(path)}, ${JSON.stringify(id)});
      } catch (error) {
        if (error.code !== "EIO") throw error;
      }
      console.log("{}");
    `;
      await faultProcess(home, recover, boundary, side);
      const intermediate = JSON.parse(await readFile(path, "utf8")).session;
      const renamed =
        boundary === "directory-sync" ||
        (boundary === "projection-rename" && side === "after");
      expect(intermediate.eventWatermark).toBe(renamed ? 2 : 1);
      expect(intermediate.questionPending).toBe(renamed ? undefined : true);
      const recovered = await persistOrphan(path, id);
      expect(recovered).toMatchObject({
        eventWatermark: 2,
        finishedAt: terminal.finishedAt,
      });
      expect(recovered?.questionPending).toBeUndefined();
      expect((await readCallerEvents(id, 2)).map(({ type }) => type)).toEqual([
        "question_asked",
        "question_closed",
      ]);
      expect((await readCallerEvents(id, 2))[1]).toMatchObject({
        seq: 2,
        questionId,
        at: terminal.finishedAt,
      });
      expect(await persistOrphan(path, id)).toEqual(recovered);
    } finally {
      if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a missing lease with unknown ownership and a replacement record cannot authorize question recovery",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "taube-uncertain-owner-"));
    const previous = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    try {
      const source =
        writer.slice(0, writer.indexOf("const answer =")) +
        `console.log(JSON.stringify({id: record.id}));`;
      const { id } = await faultProcess(home, source);
      const path = join(home, "sessions", `${id}.json`);
      const value = JSON.parse(await readFile(path, "utf8"));
      const { writeFile } = await import("node:fs/promises");
      value.owner = { pid: 987654, lease: true };
      await writeFile(path, JSON.stringify(value));
      await rm(join(home, "leases", id), { force: true });
      const stillOpen = await persistOrphan(path, id);
      expect(stillOpen).toMatchObject({
        status: "running",
        questionPending: true,
        eventWatermark: 1,
      });
      value.session.id = "3aaad00d-0000-4000-8000-000000000000";
      await writeFile(path, JSON.stringify(value));
      const replacement = await readFile(path, "utf8");
      expect(await persistOrphan(path, id)).toBeUndefined();
      expect(await readFile(path, "utf8")).toBe(replacement);
      expect(await readCallerEvents(id, 2)).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.each(
  [
    "attachment-write",
    "attachment-sync",
    "attachment-link",
    "attachment-directory-sync",
  ].flatMap((boundary) =>
    ["before", "after"].map((side) => ({ boundary, side })),
  ),
)(
  "attachment persistence fault: $side $boundary",
  async ({ boundary, side }) => {
    const home = await mkdtemp(join(tmpdir(), "taube-attachment-fault-"));
    try {
      const sessionId = "3aaad00d-0000-4000-8000-000000000000";
      const module = resolve(
        import.meta.dir,
        "../../src/sessions/attachments.ts",
      );
      const source = `
        import { storeAttachment, readStoredAttachment } from ${JSON.stringify(module)};
        import { readdir } from "node:fs/promises";
        import { join } from "node:path";
        const id = ${JSON.stringify(sessionId)};
        process.env.CALLER_FAULT_ARMED = "1";
        let fault = false;
        try {
          await storeAttachment(id, "fixture.txt", Buffer.from("complete"));
        } catch (error) {
          if (error.code !== "EIO") throw error;
          fault = true;
        }
        const entries = await readdir(join(process.env.LOSOFT_TAUBE_HOME, "attachments", id));
        process.env.CALLER_FAULT_ARMED = "0";
        const retried = await storeAttachment(id, "fixture.txt", Buffer.from("complete"));
        const bytes = await readStoredAttachment(id, retried.id);
        console.log(JSON.stringify({ fault, entries, hash: retried.id, text: bytes.toString("utf8") }));
      `;
      const result = await faultProcess(home, source, boundary, side);
      const linked =
        boundary === "attachment-directory-sync" ||
        (boundary === "attachment-link" && side === "after");
      expect(result.fault).toBe(true);
      expect(result.entries).toEqual(linked ? [result.hash] : []);
      expect(result.text).toBe("complete");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.each(["reply", "interrupt"])(
  "question admission loses its prompt scope on %s during enrichment",
  async (ending) => {
    const home = await mkdtemp(join(tmpdir(), "taube-question-scope-"));
    try {
      const tools = resolve(
        import.meta.dir,
        "../../src/dispatch/caller-tools.ts",
      );
      const source = `
        import { startSession } from ${JSON.stringify(sessions)};
        import { openTurnJournal } from ${JSON.stringify(journal)};
        import { CallerTools } from ${JSON.stringify(tools)};
        const record = await startSession("codex", process.cwd(), null);
        const journal = await openTurnJournal(record.id);
        await record.initializeCallerState();
        await journal.start("brief");
        let invalidate = true;
        const reserved = new Set();
        const caller = new CallerTools({
          record, journal, cwd: process.cwd(), instruction: "brief",
          signal: new AbortController().signal, questionCapacity: 1,
          reserve(id) {
            reserved.add(id);
            if (invalidate) {
              if (${JSON.stringify(ending)} === "reply") caller.endPrompt();
              else caller.reserveInterrupt(1);
            }
            return true;
          },
          release: (id) => reserved.delete(id),
          enqueue: async () => false,
          fail: (error) => { throw error; },
          onQuestion: () => {},
        });
        const question = { context: "brief", finding: "fixture", question: "Proceed?",
          kind: "text", recommendation: { text:"yes", why:"ready" } };
        const rejection = await caller.call("ask_caller", question)
          .then(() => null, (error) => error.message);
        const reservations = reserved.size;
        invalidate = false;
        await caller.call("ask_caller", question);
        await caller.close();
        await journal.close("interrupted");
        await record.finish("interrupted", 130);
        console.log(JSON.stringify({ id:record.id, rejection, reservations }));
      `;
      const { id, rejection, reservations } = await faultProcess(home, source);
      expect(rejection).toBe("Question prompt scope ended before admission.");
      expect(reservations).toBe(0);
      const stored = JSON.parse(
        await readFile(join(home, "sessions", `${id}.json`), "utf8"),
      ).session;
      expect(stored.questions).toHaveLength(1);
      expect(stored.eventWatermark).toBe(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("the real question expiry path closes a default-deadline question without applying a recommendation", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-default-expiry-"));
  const tools = resolve(import.meta.dir, "../../src/dispatch/caller-tools.ts");
  try {
    const source = `
      import { startSession } from ${JSON.stringify(sessions)};
      import { CallerTools } from ${JSON.stringify(tools)};
      import { openTurnJournal } from ${JSON.stringify(journal)};
      import { readCallerEvents } from ${JSON.stringify(resolve(import.meta.dir, "../../src/turn-history.ts"))};
      const { setTimeout: actual } = globalThis;
      let timerDelay;
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay > 299000 && delay <= 300000) {
          timerDelay = delay;
          return actual(fn, 0, ...args);
        }
        return actual(fn, delay, ...args);
      };
      const record = await startSession("codex", process.cwd(), null);
      const journal = await openTurnJournal(record.id);
      let question;
      let enqueued = false;
      const caller = new CallerTools({
        record, journal, cwd: process.cwd(), instruction: "brief",
        signal: new AbortController().signal, questionCapacity: 1,
        reserve: () => true, release: () => {},
        enqueue: async () => { enqueued = true; return false; },
        fail: (error) => { throw error; },
        onQuestion: (value) => { question = value; },
      });
      await record.initializeCallerState();
      await journal.start("brief");
      await caller.call("ask_caller", {
        context: "brief", finding: "fixture", question: "Proceed?", kind: "text",
        recommendation: { text:"yes", why:"ready" },
      });
      await caller.wait();
      await caller.close();
      await journal.close("interrupted");
      await record.finish("interrupted", 130);
      const events = await readCallerEvents(record.id, 2);
      console.log(JSON.stringify({timerDelay, deadline: Date.parse(question.deadline) - Date.parse(question.at), enqueued, events}));
    `;
    const result = await faultProcess(home, source);
    expect(result.deadline).toBe(300_000);
    expect(result.timerDelay).toBeGreaterThan(299_000);
    expect(result.enqueued).toBe(false);
    expect(result.events).toMatchObject([
      { type: "question_asked", seq: 1 },
      { type: "question_closed", seq: 2, reason: "expired" },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each(
  ["submission-payload", "submission-manifest"].flatMap((boundary) =>
    ["before", "after"].map((side) => ({ boundary, side })),
  ),
)("submission staging fault: $side $boundary", async ({ boundary, side }) => {
  const home = await mkdtemp(join(tmpdir(), "taube-submission-fault-"));
  try {
    const sessionId = "3aaad00d-0000-4000-8000-000000000000";
    const module = resolve(
      import.meta.dir,
      "../../src/sessions/answer-submission.ts",
    );
    const source = `
        import { stageSubmission } from ${JSON.stringify(module)};
        import { readdir } from "node:fs/promises";
        import { join } from "node:path";
        const id = ${JSON.stringify(sessionId)};
        process.env.CALLER_FAULT_ARMED = "1";
        let fault = false;
        try {
          await stageSubmission({sessionId:id, questionId:"fixture", actor:{
            host:"codex", conversationId:"fixture", dispatcher:null,
          }}, [{name:"fixture.txt", data:Buffer.from("entire file").toString("base64")}]);
        } catch (error) {
          if (error.code !== "EIO") throw error;
          fault = true;
        }
        console.log(JSON.stringify({fault, remaining:await readdir(join(process.env.LOSOFT_TAUBE_HOME, "submissions", id))}));
      `;
    expect(await faultProcess(home, source, boundary, side)).toEqual({
      fault: true,
      remaining: [],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

async function waitForMarker(path: string) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await Bun.file(path).exists()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Missing persistence marker ${path}`);
}

function startFaultBarrier(
  home: string,
  boundary: string,
  side: string,
  source: string,
) {
  return Bun.spawn(
    [
      Bun.which("node") ?? "node",
      "--import",
      hook,
      "--input-type=module",
      "-e",
      source,
    ],
    {
      env: {
        ...process.env,
        LOSOFT_TAUBE_HOME: home,
        CALLER_FAULT_AT: boundary,
        CALLER_FAULT_SIDE: side,
        CALLER_FAULT_ARMED: "1",
      },
      stderr: "pipe",
    },
  );
}

test.skipIf(process.platform !== "linux")(
  "staging refuses publication after a submission directory swap",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "taube-submission-swap-"));
    const sessionId = "3aaad00d-0000-4000-8000-000000000000";
    const store = resolve(
      import.meta.dir,
      "../../src/sessions/answer-submission.ts",
    );
    const child = startFaultBarrier(
      home,
      "submission-payload",
      "hold",
      `
    import { stageSubmission } from ${JSON.stringify(store)};
    await stageSubmission({sessionId:${JSON.stringify(sessionId)}, questionId:"fixture",
      actor:{host:"codex", conversationId:"fixture", dispatcher:null}},
      [{name:"fixture.txt", data:Buffer.from("private bytes").toString("base64")}]);
  `,
    );
    try {
      await waitForMarker(join(home, "fault-held"));
      const root = join(home, "submissions", sessionId);
      const [entry] = await readdir(root);
      const folder = join(root, entry);
      const destination = join(home, "replacement");
      await mkdir(destination);
      await writeFile(join(destination, "keep"), "original");
      await rename(root, join(home, "moved-session"));
      await mkdir(root);
      await symlink(destination, folder);
      await writeFile(join(home, "fault-release"), "");
      expect(await child.exited).not.toBe(0);
      expect(await new Response(child.stderr).text()).toContain(
        "changed during staging",
      );
      expect(await readdir(destination)).toEqual(["keep"]);
      expect(await readFile(join(destination, "keep"), "utf8")).toBe(
        "original",
      );
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  scaled(15_000),
);

test.skipIf(process.platform !== "linux").each([false, true])(
  "recordless prune resumes a killed sweep and preserves replacement stores (%s)",
  async (replace) => {
    const home = await mkdtemp(join(tmpdir(), "taube-recordless-retry-"));
    const id = "3aaad00d-0000-4000-8000-000000000000";
    const folder = join(home, "attachments", id);
    const prune = resolve(import.meta.dir, "../../src/sessions-prune.ts");
    const source = `
      import { pruneSessions } from ${JSON.stringify(prune)};
      console.log(JSON.stringify(await pruneSessions({olderThan:"30d", dispatcher:null, apply:true})));
    `;
    await mkdir(join(home, "sessions"), { recursive: true });
    await mkdir(folder, { recursive: true });
    const names = ["a".repeat(64), "b".repeat(64)];
    for (const name of names) await writeFile(join(folder, name), "old");
    await utimes(folder, 1, 1);
    const child = startFaultBarrier(
      home,
      "recordless-unlink",
      "after-hold",
      source,
    );
    try {
      await waitForMarker(join(home, "fault-held"));
      expect(await readdir(folder)).toHaveLength(1);
      child.kill("SIGKILL");
      await child.exited;
      if (replace) {
        await rename(folder, join(home, "old"));
        await mkdir(folder);
        await writeFile(join(folder, names[0]), "replacement");
      }
      const result = await faultProcess(home, source);
      if (replace) {
        expect(result.removedRecordlessStoreIds).toBeUndefined();
        expect(await readFile(join(folder, names[0]), "utf8")).toBe(
          "replacement",
        );
      } else {
        expect(result.removedRecordlessStoreIds).toEqual([id]);
        expect(await readdir(join(home, "attachments"))).toEqual([]);
      }
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  scaled(15_000),
);

test.skipIf(process.platform !== "linux")(
  "prune can identify a submitter killed before writing its attachment payload",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "taube-submission-owner-loss-"));
    let submitter: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const { id, questionId } = await faultProcess(
        home,
        terminatedWithOpenQuestion,
      );
      const path = join(home, "sessions", `${id}.json`);
      const prune = resolve(import.meta.dir, "../../src/sessions-prune.ts");
      await faultProcess(
        home,
        `
        import { persistOrphan } from ${JSON.stringify(sessions)};
        const closed = await persistOrphan(${JSON.stringify(path)}, ${JSON.stringify(id)});
        console.log(JSON.stringify({seq:closed.eventWatermark}));
      `,
      );
      const staging = resolve(
        import.meta.dir,
        "../../src/sessions/answer-submission.ts",
      );
      submitter = Bun.spawn(
        [
          Bun.which("node") ?? "node",
          "--import",
          hook,
          "--input-type=module",
          "-e",
          `
          import { stageSubmission } from ${JSON.stringify(staging)};
          process.env.CALLER_FAULT_ARMED = "1";
          await stageSubmission({
            sessionId:${JSON.stringify(id)}, questionId:${JSON.stringify(questionId)},
            actor:{host:"codex", conversationId:"fixture", dispatcher:null},
          }, [{name:"fixture.txt", data:Buffer.from("payload").toString("base64")}]);
        `,
        ],
        {
          env: {
            ...process.env,
            LOSOFT_TAUBE_HOME: home,
            CALLER_FAULT_AT: "submission-payload",
            CALLER_FAULT_SIDE: "hold",
          },
          stderr: "pipe",
        },
      );
      await waitForMarker(join(home, "fault-held"));
      const root = join(home, "submissions", id);
      const [entry] = await readdir(root);
      const folder = join(root, entry);
      expect(await readdir(folder)).toEqual(["manifest.json"]);
      submitter.kill("SIGKILL");
      await submitter.exited;
      await utimes(join(folder, "manifest.json"), 1, 1);
      const result = await faultProcess(
        home,
        `
        import { pruneSessions } from ${JSON.stringify(prune)};
        console.log(JSON.stringify(await pruneSessions({olderThan:"30d", dispatcher:null, apply:true})));
      `,
      );
      expect(result).toMatchObject({ deletedCount: 0, failedIds: [] });
      expect(await readdir(root)).toEqual([]);
      expect(await Bun.file(path).exists()).toBe(true);
    } finally {
      if (submitter?.exitCode === null) submitter.kill("SIGKILL");
      await submitter?.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  scaled(15_000),
);

test.skipIf(process.platform !== "linux")(
  "prune cannot remove the journal or record while recovery holds the session lock",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "taube-prune-recovery-"));
    const old = "2001-02-01T00:00:00.000Z";
    const { promise: done, resolve: complete } = Promise.withResolvers<void>();
    let recovery: Promise<unknown> | undefined;
    let pruning: Promise<unknown> | undefined;
    try {
      const { id } = await faultProcess(home, terminatedWithOpenQuestion);
      const path = join(home, "sessions", `${id}.json`);
      const value = JSON.parse(await readFile(path, "utf8"));
      value.session.startedAt = old;
      value.session.finishedAt = old;
      await writeFile(path, JSON.stringify(value));
      recovery = faultProcess(
        home,
        `
      import { persistOrphan } from ${JSON.stringify(sessions)};
      process.env.CALLER_FAULT_ARMED = "1";
      const result = await persistOrphan(${JSON.stringify(path)}, ${JSON.stringify(id)});
      console.log(JSON.stringify({seq:result.eventWatermark, pending:!!result.questionPending}));
    `,
        "journal-sync",
        "hold",
      );
      void recovery.catch(complete);
      await Promise.race([waitForMarker(join(home, "fault-held")), done]);
      const leases = resolve(import.meta.dir, "../../src/session-lease.ts");
      const prune = resolve(import.meta.dir, "../../src/sessions-prune.ts");
      pruning = faultProcess(
        home,
        `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { withSessionLock } from ${JSON.stringify(leases)};
      import { pruneSessions } from ${JSON.stringify(prune)};
      const acquired = await withSessionLock(${JSON.stringify(id)}, async () => true, 0);
      if (acquired !== undefined) throw new Error("Recovery did not hold the lock.");
      await writeFile(join(process.env.LOSOFT_TAUBE_HOME, "prune-contender"), "");
      console.log(JSON.stringify(await pruneSessions({olderThan:"30d", dispatcher:null, apply:true})));
    `,
      );
      await waitForMarker(join(home, "prune-contender"));
      expect(await Bun.file(path).exists()).toBe(true);
      expect(await Bun.file(join(home, "turns", `${id}.ndjson`)).exists()).toBe(
        true,
      );
      await writeFile(join(home, "fault-release"), "");
      expect(await recovery).toEqual({ seq: 2, pending: false });
      expect(await pruning).toMatchObject({ deletedCount: 1, failedIds: [] });
      expect(await Bun.file(path).exists()).toBe(false);
    } finally {
      await writeFile(join(home, "fault-release"), "");
      await Promise.allSettled([recovery, pruning]);
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.each(
  [false, true].flatMap((explicit) =>
    [false, true].flatMap((canContinue) => [
      ...[-1, 0, 1].map((offset) => ({
        explicit,
        canContinue,
        offset,
        interrupt: "none",
      })),
      ...["cancelled", "lost"].map((interrupt) => ({
        explicit,
        canContinue,
        offset: 0,
        interrupt,
      })),
    ]),
  ),
)(
  "manual answer one millisecond before, at, and after the deadline ($explicit/$canContinue/$offset/$interrupt)",
  async (row) => {
    const home = await mkdtemp(join(tmpdir(), "taube-expiry-race-"));
    const tools = resolve(
      import.meta.dir,
      "../../src/dispatch/caller-tools.ts",
    );
    try {
      const source = `
      import { startSession } from ${JSON.stringify(sessions)};
      import { CallerTools } from ${JSON.stringify(tools)};
      import { openTurnJournal } from ${JSON.stringify(journal)};
      import { readCallerEvents } from ${JSON.stringify(resolve(import.meta.dir, "../../src/turn-history.ts"))};
      const { explicit, canContinue, offset, interrupt } = ${JSON.stringify(row)};
      const realNow = Date.now;
      const realTimer = globalThis.setTimeout;
      let now = realNow();
      let fireDeadline;
      Date.now = () => now;
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (explicit ? delay >= 999 && delay < 1500 : delay >= 299000 && delay < 301000) {
          fireDeadline = () => fn(...args);
          return undefined;
        }
        return realTimer(fn, delay, ...args);
      };
      const record = await startSession("codex", process.cwd(), null);
      const journal = await openTurnJournal(record.id);
      let question;
      const caller = new CallerTools({
        record, journal, cwd: process.cwd(), instruction: "brief",
        signal: new AbortController().signal, questionCapacity: 1,
        ...(explicit && { deadlineMs: 1000 }),
        reserve: () => true, release: () => {},
        enqueue: async (_request, _id, commit) => { await commit(new Date().toISOString()); return true; },
        fail: (error) => { throw error; },
        onQuestion: (value) => { question = value; },
      });
      await record.initializeCallerState();
      await journal.start("brief");
      await caller.call("ask_caller", {
        context: "brief", finding: "fixture", question: "Proceed?", kind: "text", canContinue,
        recommendation: { text:"recommendation", why:"ready" },
      });
      if (interrupt !== "none") caller.reserveInterrupt(1);
      now = Date.parse(question.deadline) + offset;
      const waiting = caller.wait();
      const accepted = await caller.accept({
        type: "answer", questionId: question.id, answerer: "caller", input: { text:"manual" },
      });
      fireDeadline();
      const suspended = interrupt !== "none" && Boolean(caller.wait());
      if (interrupt !== "none") await caller.settleInterrupt(1, interrupt === "cancelled");
      const answer = await waiting;
      await caller.close();
      await journal.close("interrupted");
      await record.finish("interrupted", 130);
      const events = await readCallerEvents(record.id, 2);
      Date.now = realNow;
      console.log(JSON.stringify({ accepted, answer, events, suspended }));
    `;
      const result = await faultProcess(home, source);
      expect(result.accepted).toBe(row.offset < 0);
      expect(result.events).toHaveLength(2);
      expect(result.suspended).toBe(row.interrupt !== "none");
      if (row.interrupt === "cancelled")
        expect(result.events[1]).toMatchObject({
          type: "question_closed",
          reason: "cancelled",
        });
      else if (row.offset < 0)
        expect(result.answer).toMatchObject({
          text: "manual",
          autoApplied: false,
        });
      else if (row.explicit)
        expect(result.answer).toMatchObject({
          text: "recommendation",
          autoApplied: true,
        });
      else
        expect(result.events[1]).toMatchObject({
          type: "question_closed",
          reason: "expired",
        });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.each(
  [false, true].flatMap((explicit) =>
    [-1, 0, 1].map((offset) => ({ explicit, offset })),
  ),
)(
  "confirmed terminal time controls orphan closure around the deadline ($explicit/$offset)",
  async ({ explicit, offset }) => {
    const home = await mkdtemp(join(tmpdir(), "taube-owner-deadline-"));
    const prior = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = home;
    try {
      const { id, questionId } = await faultProcess(
        home,
        terminatedWithOpenQuestion,
      );
      const path = join(home, "sessions", `${id}.json`);
      const stored = JSON.parse(await readFile(path, "utf8"));
      const question = stored.session.questions[0].question;
      const deadline = Date.parse(question.at) + (explicit ? 1000 : 300000);
      const finishedAt = new Date(deadline + offset).toISOString();
      question.deadline = new Date(deadline).toISOString();
      stored.session.finishedAt = finishedAt;
      await writeFile(path, JSON.stringify(stored));
      const [first, retry] = await Promise.all([
        persistOrphan(path, id),
        persistOrphan(path, id),
      ]);
      expect(first).toEqual(retry);
      expect(first?.questions?.[0].answer).toBeUndefined();
      expect((await readCallerEvents(id, 2))[1]).toMatchObject({
        type: "question_closed",
        seq: 2,
        at: finishedAt,
        questionId,
        reason: offset < 0 ? "cancelled" : "expired",
      });
    } finally {
      if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = prior;
      await rm(home, { recursive: true, force: true });
    }
  },
);
