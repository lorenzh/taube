import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchSessions } from "../../src/session-watch.ts";
import { readQuestion } from "../../src/sessions/question.ts";
import { readCurrentSession, startSession } from "../../src/sessions.ts";
import {
  readAttemptTurn,
  readCallerEvents,
  turnDeltas,
} from "../../src/turn-history.ts";
import { openTurnJournal } from "../../src/turn-journal.ts";

test("turn replay holds a queued answer and its event until the same watermark commits", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-turn-projection-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const record = await startSession("codex", home, null);
    const journal = await openTurnJournal(record.id);
    await journal.start("opening");
    const at = new Date().toISOString();
    const question = {
      ...readQuestion({
        kind: "text",
        context: "brief",
        finding: "evidence",
        question: "Proceed?",
        recommendation: { text: "yes", why: "ready" },
      }).question,
      id: randomUUID(),
      at,
      attachments: [],
      sessionContext: { brief: "brief" },
    };
    const admitted = await journal.admitQuestion(question, 1);
    await record.setQuestions([{ question }], true, admitted);
    const answer = {
      questionId: question.id,
      messageId: randomUUID(),
      at,
      delivery: "follow_up" as const,
      text: "yes",
      answerer: "caller",
      autoApplied: false,
      attachments: [],
    };
    const answered = await journal.queueAnswer(answer, 1, at);
    const selected = await readCurrentSession(
      join(home, "sessions", `${record.id}.json`),
    );
    const stream = turnDeltas(selected, {
      watch: true,
      signal: new AbortController().signal,
    });
    try {
      const { value: snapshot } = await stream.next();
      expect(snapshot).toMatchObject({
        type: "snapshot",
        eventWatermark: admitted,
        questionPending: true,
        runEvents: [{ type: "question_asked", seq: admitted, kind: "text" }],
      });
      expect(snapshot).not.toHaveProperty("messages");
      await record.setQuestions([{ question, answer }], false, answered);
      expect((await stream.next()).value).toMatchObject({
        type: "message",
        message: { messageId: answer.messageId },
      });
      expect((await stream.next()).value).toMatchObject({
        type: "event",
        turn: null,
        index: 0,
        event: { type: "question_answered", seq: answered, kind: "text" },
      });
      expect((await stream.next()).value).toMatchObject({
        type: "session",
        eventWatermark: answered,
      });
    } finally {
      await stream.return();
      await journal.close("interrupted");
      await record.finish("interrupted", 130);
    }
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("reconnected readers skip an unknown sequenced event and consume the next known caller event and final reply", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-reconnect-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const id = randomUUID();
    const record = await startSession("codex", home, null, id);
    const journal = await openTurnJournal(id, "request");
    await journal.delivery(true);
    await journal.start("opening");
    const at = new Date().toISOString();
    const question = {
      ...readQuestion({
        kind: "text",
        context: "brief",
        finding: "evidence",
        question: "Proceed?",
        recommendation: { text: "yes", why: "ready" },
      }).question,
      id: randomUUID(),
      at,
      attachments: [],
      sessionContext: { brief: "brief" },
    };
    const seq = await journal.admitQuestion(question, 1);
    await record.setQuestions([{ question }], true, seq);
    const connected = watchSessions({
      dispatcher: null,
      id,
      exitOnFinish: true,
    });
    try {
      expect((await connected.next()).value).toMatchObject({
        type: "snapshot",
        sessions: [{ questionPending: true, eventWatermark: 1 }],
      });
      expect((await connected.next()).value).toMatchObject({
        type: "question_asked",
        seq: 1,
      });
    } finally {
      await connected.return();
    }
    const messageId = randomUUID();
    const answer = {
      questionId: question.id,
      messageId,
      at,
      delivery: "follow_up" as const,
      text: "yes",
      answerer: "caller",
      autoApplied: false,
      attachments: [],
    };
    const answered = await journal.queueAnswer(answer, 1, at);
    await record.setQuestions([{ question, answer }], false, answered);
    journal.setStopReason("end_turn", "provisional");
    await journal.end("completed");
    await journal.sending(messageId);
    await journal.delivery(true, messageId);
    await journal.start("Caller answer", messageId, at, question.id);
    const progress = { phase: "validate", at };
    const path = join(home, "turns", `${id}.ndjson`);
    const additive = [
      {
        type: "future_caller_detail",
        seq: 3,
        number: 0,
        at,
        detail: "private-future",
      },
      { type: "progress", seq: 4, number: 0, ...progress },
    ];
    await appendFile(
      path,
      `${additive.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
    await record.setProgress(progress, 4);
    journal.setStopReason("end_turn", "correlated final");
    await journal.close("completed");
    await record.finish("completed", 0);
    const replay = [];
    for await (const event of watchSessions({
      dispatcher: null,
      id,
      exitOnFinish: true,
    }))
      replay.push(event);
    expect(replay).toMatchObject([
      {
        type: "snapshot",
        sessions: [{ status: "completed", eventWatermark: 4 }],
      },
      { type: "question_asked", seq: 1 },
      { type: "question_answered", seq: 2 },
      { type: "progress", seq: 4, phase: "validate" },
    ]);
    expect(JSON.stringify(replay)).not.toContain("private-future");
    const selected = await readCurrentSession(
      join(home, "sessions", `${id}.json`),
    );
    const turns = turnDeltas(selected, {
      watch: false,
      signal: new AbortController().signal,
    });
    try {
      expect((await turns.next()).value).toMatchObject({
        type: "snapshot",
        turns: [
          { finalResponse: "provisional" },
          { finalResponse: "correlated final" },
        ],
      });
    } finally {
      await turns.return();
    }
    expect(await readAttemptTurn(selected, "request")).toMatchObject({
      correlated: true,
      reply: "correlated final",
      correlationFailure: undefined,
    });
    const intact = await readFile(path, "utf8");
    await writeFile(
      path,
      intact.replace(
        '"type":"future_caller_detail","seq":3',
        '"type":"future_caller_detail","seq":8',
      ),
    );
    expect((await readCallerEvents(id, 4)).map(({ seq }) => seq)).toEqual([
      1, 2,
    ]);
    expect(await readAttemptTurn(selected, "request")).toMatchObject({
      reply: undefined,
      correlationFailure: "correlated_delivery_unresolved",
    });
    await writeFile(path, intact);
    expect((await readCallerEvents(id, 4)).map(({ seq }) => seq)).toEqual([
      1, 2, 4,
    ]);
    expect(await readAttemptTurn(selected, "request")).toMatchObject({
      reply: "correlated final",
    });
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("watch preserves legacy absence and drops a removed session from the next public snapshot", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-watch-removal-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  const controller = new AbortController();
  const watch = watchSessions({ dispatcher: null, signal: controller.signal });
  try {
    const record = await startSession("codex", home, null);
    await record.finish("completed", 0);
    const first = (await watch.next()).value;
    expect(first).toMatchObject({
      type: "snapshot",
      sessions: [{ id: record.id }],
    });
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain("callerTools");
    expect(serialized).not.toContain("eventWatermark");
    await rm(join(home, "sessions", `${record.id}.json`));
    expect((await watch.next()).value).toEqual({
      type: "snapshot",
      sessions: [],
    });
  } finally {
    controller.abort();
    await watch.return();
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
