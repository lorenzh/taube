import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionRecord } from "../src/contract.ts";
import { sendSessionMessage } from "../src/session-channel.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { unavailableCallerTools } from "./fixtures/caller-tools.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/session-send-agent.ts");
const node = Bun.which("node") ?? "node";
const children: ReturnType<typeof Bun.spawn>[] = [];
const initialPrompt = "hold initial turn";
const owner = "owner";
const messageIdMatcher = expect.stringMatching(
  /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i,
);
const unknownSelection = {
  requested: { model: null, effort: null },
  confirmed: { model: null, effort: null },
};
let home: string;
let workspace: string;
let invocation: string;
let state: string;
let trace: string;
let release: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "taube-send-")));
  invocation = join(home, "invocation");
  workspace = join(home, "workspace with spaces");
  state = join(home, "state");
  trace = join(home, "acp-trace");
  release = join(home, "finish-initial-turn");
  await Promise.all([
    mkdir(invocation),
    mkdir(workspace),
    writeFile(trace, ""),
  ]);
  await configureAdapter();
});

async function configureAdapter(...args: string[]) {
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv: [process.execPath, peer, ...args] } },
    }),
  );
}

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  }
  await Promise.all(children.splice(0).map((child) => child.exited));
  await rm(home, { recursive: true, force: true });
});

type CliOptions = {
  input?: string;
  dispatcher?: string;
  readable?: string[];
  callerSessionId?: string;
  timeout?: number;
};

async function startCli(
  args: string[],
  {
    input = "",
    dispatcher,
    readable,
    callerSessionId,
    timeout = 15_000,
  }: CliOptions = {},
) {
  const files = await mkdtemp(join(home, "cli-"));
  const stdin = Bun.file(join(files, "stdin"));
  const stdout = Bun.file(join(files, "stdout"));
  const stderr = Bun.file(join(files, "stderr"));
  await Bun.write(stdin, input);
  const child = Bun.spawn(
    [
      node,
      ...(readable
        ? ["--permission", ...readable.map((path) => `--allow-fs-read=${path}`)]
        : []),
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      ...args,
    ],
    {
      cwd: invocation,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        GROK_SESSION_ID: callerSessionId ?? detectedCallerEnv.GROK_SESSION_ID,
        HOME: home,
        LOSOFT_TAUBE_HOME: state,
        TAUBE_DISPATCHER: dispatcher,
        TAUBE_TEST_SEND_TRACE: trace,
        TAUBE_TEST_SEND_RELEASE: release,
      },
      timeout,
      killSignal: "SIGKILL",
      stdin,
      stdout,
      stderr,
    },
  );
  children.push(child);
  return { child, stdout, stderr };
}

async function result({
  child,
  stdout,
  stderr,
}: Awaited<ReturnType<typeof startCli>>) {
  const status = await child.exited;
  const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
  return { status, out, err };
}

async function runCli(args: string[], options?: CliOptions) {
  return result(await startCli(args, options));
}

function dispatch(output: "text" | "json", ...args: string[]) {
  return ["dispatch", "codex", "--cwd", workspace, "--output", output, ...args];
}

async function sessions(): Promise<SessionRecord[]> {
  const { status, out, err } = await runCli(["sessions", "--all"]);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  return JSON.parse(out).sessions;
}

async function startHeldDispatch(output: "text" | "json", ...args: string[]) {
  const running = await startCli(
    dispatch(output, "--prompt", initialPrompt, ...args),
    {
      dispatcher: owner,
      timeout: 45_000,
    },
  );
  await waitForPrompt(initialPrompt, running);
  const active = await sessions();
  expect(active).toEqual([
    expect.objectContaining({
      id: expect.any(String),
      acpSessionId: expect.any(String),
      status: "running",
      dispatcher: owner,
    }),
  ]);
  return { running, session: active[0] };
}

async function waitForPrompt(
  prompt: string,
  running: Awaited<ReturnType<typeof startCli>>,
  timeout = 6_000,
) {
  const deadline = Date.now() + timeout;
  while (!(await readFile(trace, "utf8")).includes(JSON.stringify(prompt))) {
    if (Date.now() >= deadline || running.child.exitCode !== null)
      throw new Error(
        `Fixture did not receive ${prompt}: ${await running.stderr.text()}`,
      );
    await Bun.sleep(20);
  }
}

test(
  "a request ID routes follow-ups and watch events and a duplicate leaves the active channel intact",
  async () => {
    const requestId = "../review/α";
    const selector = ["--request-id", requestId];
    const { running, session } = await startHeldDispatch("json", ...selector);
    expect(session.requestId).toBe(requestId);
    expect(session.id).not.toBe(requestId);
    const send = ["sessions", "send", ...selector, "--prompt", "second turn"];
    const compact = ["sessions", "compact", ...selector];
    const watch = [
      "sessions",
      "watch",
      ...selector,
      "--once",
      "--status",
      "finished",
    ];
    const duplicate = dispatch("json", ...selector, "--prompt", "duplicate");
    const collision = await runCli(duplicate, { dispatcher: owner });
    expect(collision.status).toBe(1);
    expect(JSON.parse(collision.out)).toMatchObject({
      requestId,
      sessionId: null,
      status: "failed",
      error: expect.stringMatching(/already exists/i),
    });
    const foreign = { dispatcher: "other" };
    for (const args of [send, watch, compact]) {
      const missing = await runCli(args, foreign);
      expect(missing.status).toBe(1);
      expect(missing.err).toMatch(/not found in the selected scope/i);
    }
    const other = await runCli(
      dispatch("json", ...selector, "--prompt", "other turn"),
      foreign,
    );
    expect(other.status).toBe(0);
    const otherId = JSON.parse(other.out).sessionId;
    expect(otherId).not.toBe(session.id);
    for (const args of [send, watch, compact]) {
      const ambiguous = await runCli([...args, "--all"]);
      expect(ambiguous.status).toBe(1);
      expect(ambiguous.err).toMatch(/ambiguous/i);
    }
    const watching = await startCli(watch, {
      dispatcher: owner,
      readable: [resolve(import.meta.dir, ".."), home],
    });
    const queued = await runCli(send, { dispatcher: owner });
    expect(queued.status).toBe(0);
    expect(JSON.parse(queued.out)).toEqual({
      sessionId: session.id,
      status: "queued",
      messageId: messageIdMatcher,
    });
    await writeFile(release, "");
    const completed = await result(running);
    expect(completed.status).toBe(0);
    expect(JSON.parse(completed.out)).toMatchObject({
      sessionId: session.id,
      requestId,
      text: `[${initialPrompt}]\n[second turn]`,
    });
    expect(await readdir(join(state, "channels"))).toEqual([]);
    const event = await result(watching);
    expect(event.status).toBe(0);
    expect(JSON.parse(event.out)).toMatchObject({
      type: "status",
      session: { id: session.id, status: "completed", requestId },
    });
    const before = await sessions();
    expect(before).toHaveLength(2);
    expect((await runCli(duplicate, { dispatcher: owner })).status).toBe(1);
    expect(await sessions()).toEqual(before);
  },
  scaled(45_000),
);

test(
  "read-only wait and turns select a named request with a detected caller",
  async () => {
    const selector = ["--request-id", "review"];
    const completed = await runCli(
      dispatch("json", ...selector, "--prompt", "review"),
      { dispatcher: owner },
    );
    expect(completed.status, completed.err).toBe(0);
    const id = JSON.parse(completed.out).sessionId;
    const [waited, turns] = await Promise.all(
      ["wait", "turns"].map((command) =>
        runCli(["sessions", command, ...selector], {
          dispatcher: owner,
          readable: [resolve(import.meta.dir, ".."), home],
        }),
      ),
    );
    expect(waited.status, waited.err).toBe(0);
    expect(JSON.parse(waited.out).sessions).toMatchObject([{ id }]);
    expect(turns.status, turns.err).toBe(0);
    expect(JSON.parse(turns.out).sessionId).toBe(id);
  },
  scaled(15_000),
);

test.skipIf(process.platform !== "linux")(
  "read-only scoped observers keep a killed worker's record, journal and channel intact",
  async () => {
    const { running, session } = await startHeldDispatch("json");
    running.child.kill("SIGKILL");
    await result(running);
    const name = `${session.id}.json`;
    const paths = [
      join(state, "sessions", name),
      join(state, "channels", name),
      join(state, "turns", `${session.id}.ndjson`),
    ];
    const contents = await Promise.all(paths.map((path) => readFile(path)));
    const restricted = {
      dispatcher: owner,
      readable: [resolve(import.meta.dir, ".."), home],
    };
    const wait = [
      "sessions",
      "wait",
      session.id,
      "--mine",
      "--timeout-ms",
      "250",
    ];
    const unknown = await runCli(wait, restricted);
    expect(unknown.status).toBe(1);
    expect(unknown.err).toContain(
      `waiting for sessions ${session.id} to finish`,
    );

    const observe = (args: string[]) =>
      runCli(args, { dispatcher: owner, readable: ["*"] });
    const [list, watch, waited, turns] = await Promise.all([
      observe(["sessions", "list", "--mine"]),
      observe(["sessions", "watch", "--id", session.id, "--once", "--mine"]),
      observe(wait),
      observe(["sessions", "turns", session.id, "--watch", "--mine"]),
    ]);
    for (const reply of [list, watch, waited, turns])
      expect({ status: reply.status, err: reply.err }).toEqual({
        status: 0,
        err: "",
      });
    const finishedAt = JSON.parse(list.out).sessions[0].finishedAt;
    expect(Date.parse(finishedAt)).toBeGreaterThanOrEqual(
      Date.parse(session.startedAt),
    );
    const interrupted = {
      ...session,
      status: "interrupted",
      reportedModelSource: "unavailable",
      finishedAt,
      exitCode: 130,
      failure: { code: "owner_lost" },
      error: `Owner lost: no lease renewal since ${finishedAt}.`,
    };
    expect(JSON.parse(list.out).sessions).toEqual([interrupted]);
    expect(JSON.parse(watch.out).session).toEqual(interrupted);
    expect(JSON.parse(waited.out).sessions).toEqual([
      { ...interrupted, turnNumber: 1 },
    ]);
    expect(JSON.parse(turns.out).turns[0].status).toBe("interrupted");
    expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(
      contents,
    );
  },
  scaled(15_000),
);

async function expectQueued(id: string, args: string[], options?: CliOptions) {
  const { status, out, err } = await runCli(
    ["sessions", "send", id, ...args],
    options,
  );
  expect({ status, err }).toEqual({ status: 0, err: "" });
  const receipt = JSON.parse(out);
  expect(receipt).toEqual({
    sessionId: id,
    status: "queued",
    messageId: messageIdMatcher,
  });
  return receipt.messageId as string;
}

async function history(id: string) {
  const { status, out, err } = await runCli(["sessions", "turns", id, "--all"]);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  return JSON.parse(out);
}

test.each(["early", "late"])(
  "compact uses the %s advertisement and runs in queue order on the original ACP session",
  async (mode) => {
    await configureAdapter(mode);
    const selector = ["--request-id", "work"];
    const { running, session } = await startHeldDispatch("json", ...selector);
    expect(session.contextWindow).toEqual({ used: 800, size: 4096 });
    const compact = ["sessions", "compact", ...selector, "--dispatcher", owner];
    const before = await expectQueued(session.id, [
      "--all",
      "--prompt",
      "before",
    ]);
    const receipt = await runCli(compact, {
      dispatcher: "other",
      input: "ignored",
    });
    expect({ status: receipt.status, err: receipt.err }).toEqual({
      status: 0,
      err: "",
    });
    const queued = JSON.parse(receipt.out);
    expect(queued).toEqual({
      sessionId: session.id,
      status: "queued",
      messageId: messageIdMatcher,
    });
    const after = await expectQueued(session.id, [
      "--all",
      "--prompt",
      "after",
    ]);
    const ids = [before, queued.messageId, after];
    const live = await history(session.id);
    expect(live.messages).toMatchObject(
      ids.map((messageId) => ({
        messageId,
        status: "queued",
        turnNumber: null,
      })),
    );
    await expectExchange(session, [initialPrompt]);

    await writeFile(release, "");
    expect((await result(running)).status).toBe(0);
    await expectExchange(session, [
      initialPrompt,
      "before",
      "/compact",
      "after",
    ]);
    const completed = await history(session.id);
    expect(completed.messages).toMatchObject(
      ids.map((messageId, index) => ({
        messageId,
        status: "delivered",
        turnNumber: index + 2,
      })),
    );
    expect(completed.turns[2]).toMatchObject({
      messageId: queued.messageId,
      prompt: "/compact",
      response: "[/compact]",
      status: "completed",
      stopReason: "end_turn",
    });
    expect((await sessions())[0].contextWindow).toEqual({
      used: mode === "early" ? 143 : 800,
      size: 4096,
    });
    const terminal = await runCli(compact);
    expect(terminal.status).toBe(1);
    expect(terminal.err).toContain("is completed");
  },
  scaled(25_000),
);

test(
  "compact rejects a replaced early advertisement and ignores another session's commands",
  async () => {
    await configureAdapter("withdrawn");
    const { running, session } = await startHeldDispatch("json");
    const reply = await runCli(["sessions", "compact", session.id, "--mine"], {
      dispatcher: owner,
    });
    expect(reply.status).toBe(1);
    expect(reply.out).toBe("");
    expect(reply.err).toContain("does not advertise /compact");
    expect((await history(session.id)).messages).toBeUndefined();
    // Ordinary send still passes arbitrary user text through.
    await expectQueued(session.id, ["--all", "--prompt", "/compact"]);
    await writeFile(release, "");
    expect((await result(running)).status).toBe(0);
    await expectExchange(session, [initialPrompt, "/compact"]);
  },
  scaled(15_000),
);

test(
  "a withdrawn compact is discarded while the following message still runs",
  async () => {
    await configureAdapter("early");
    const { running, session } = await startHeldDispatch("json");
    await expectQueued(session.id, ["--all", "--prompt", "withdraw compact"]);
    const receipt = await runCli(["sessions", "compact", session.id, "--all"]);
    expect(receipt.status).toBe(0);
    const { messageId } = JSON.parse(receipt.out);
    await expectQueued(session.id, ["--all", "--prompt", "hold next turn"]);
    await writeFile(release, "");
    await waitForPrompt("hold next turn", running);
    expect((await history(session.id)).messages[1]).toMatchObject({
      messageId,
      status: "discarded",
      turnNumber: null,
    });
    const rejected = await runCli(["sessions", "compact", session.id, "--all"]);
    expect(rejected.status).toBe(1);
    expect(rejected.err).toContain("does not advertise /compact");
    await writeFile(`${release}-next`, "");
    expect((await result(running)).status).toBe(0);
    await expectExchange(session, [
      initialPrompt,
      "withdraw compact",
      "hold next turn",
    ]);
  },
  scaled(15_000),
);

async function expectExchange(session: SessionRecord, instructions: string[]) {
  const events = (await readFile(trace, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events).toEqual([
    { method: "session/new", sessionId: session.acpSessionId, cwd: workspace },
    ...instructions.map((instruction) => ({
      method: "session/prompt",
      sessionId: session.acpSessionId,
      instruction,
    })),
  ]);
}

async function expectNoPromptOutsideJournal(...prompts: string[]) {
  const entries = await readdir(state, {
    recursive: true,
    withFileTypes: true,
  });
  const records = await Promise.all(
    entries
      .filter(
        (entry) => entry.isFile() && entry.parentPath !== join(state, "turns"),
      )
      .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
  );
  expect(records.length).toBeGreaterThan(0);
  for (const prompt of prompts) {
    for (const record of records) {
      expect(record).not.toContain(prompt);
      expect(record).not.toContain(JSON.stringify(prompt).slice(1, -1));
    }
  }
}

test.each(["text", "json"] as const)(
  "sessions send queues ordered follow-ups on the same ACP session with %s output",
  async (output) => {
    const { running, session } = await startHeldDispatch(output);
    const file = "follow up.txt";
    const explicit = "  explicit follow-up 2f9d\n";
    const fromFile = "  Dateigrüße 🌤️ 8ea3\nsecond line\n\n";
    const fromStdin = "  stdin follow-up 4d72  \n";
    await writeFile(join(invocation, file), fromFile);
    await expectQueued(session.id, ["--prompt", explicit], {
      dispatcher: owner,
      input: "unused stdin",
    });
    await expectQueued(
      session.id,
      ["--prompt-file", file, "--dispatcher", owner],
      { dispatcher: "another" },
    );
    await expectQueued(session.id, ["--all"], { input: fromStdin });
    await expectNoPromptOutsideJournal(
      initialPrompt,
      explicit,
      fromFile,
      fromStdin,
    );

    await writeFile(release, "");
    const reply = await result(running);
    const instructions = [initialPrompt, explicit, fromFile, fromStdin];
    const text = instructions
      .map((instruction) => `[${instruction}]`)
      .join("\n");
    expect({ status: reply.status, err: reply.err }).toEqual({
      status: 0,
      err: "",
    });
    if (output === "json") {
      expect(JSON.parse(reply.out)).toEqual({
        promptDelivered: true,
        callerTools: unavailableCallerTools("unsupported_transport"),
        dispatchDefaults: expect.any(Object),
        resultFile: null,
        resultFileSource: null,
        target: "codex",
        sessionId: session.id,
        acpSessionId: session.acpSessionId,
        sessionMode: { requested: null, applied: null },
        selection: { ...unknownSelection, confirmedAt: expect.any(String) },
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
        timing: expect.any(Object),
        status: "completed",
        reportedModelSource: "unavailable",
        exitCode: 0,
        text,
        error: null,
      });
    } else {
      expect(reply.out).toBe(text);
    }
    await expectExchange(session, instructions);
    const completed = await sessions();
    expect(completed).toEqual([
      {
        ...session,
        lastActivityAt: expect.any(String),
        timing: {
          firstOutputAt: expect.any(String),
          permissionWaitMs: 0,
          queueWaitMs: expect.any(Number),
          slotWaitMs: 0,
        },
        status: "completed",
        reportedModelSource: "unavailable",
        exitCode: 0,
        finishedAt: expect.any(String),
      },
    ]);
    const { lastActivityAt } = completed[0];
    expect(lastActivityAt).toBe(new Date(lastActivityAt ?? "").toISOString());
    await expectNoPromptOutsideJournal(
      initialPrompt,
      explicit,
      fromFile,
      fromStdin,
    );
  },
  scaled(25_000),
);

test(
  "sessions send rejects inaccessible and terminal sessions and stops after a failed turn",
  async () => {
    const { running, session } = await startHeldDispatch("json");
    const unknownId = crypto.randomUUID();
    const rejected = "rejected follow-up ced4";
    const send = (id: string, dispatcher?: string) =>
      runCli(["sessions", "send", id, "--prompt", rejected], { dispatcher });
    const [unidentified, outOfScope, unknown] = await Promise.all([
      send(session.id),
      send(session.id, "another"),
      send(unknownId, owner),
    ]);
    expect(unidentified.err).toMatch(/dispatcher/i);
    expect(outOfScope.err).toMatch(/session|scope/i);
    expect(unknown.err).toMatch(/session|scope/i);
    for (const reply of [unidentified, outOfScope, unknown]) {
      expect(reply.status).not.toBe(0);
      expect(reply.out).toBe("");
    }
    const failed = "fail queued turn";
    const abandoned = "queued after failure 5ad7";
    const sendQueued = (prompt: string) =>
      expectQueued(session.id, ["--prompt", prompt], { dispatcher: owner });
    const failedId = await sendQueued(failed);
    const abandonedId = await sendQueued(abandoned);

    await writeFile(release, "");
    const reply = await result(running);
    expect(reply.status).toBe(1);
    expect(JSON.parse(reply.out)).toEqual({
      promptDelivered: true,
      callerTools: unavailableCallerTools("unsupported_transport"),
      dispatchDefaults: expect.any(Object),
      resultFile: null,
      resultFileSource: null,
      target: "codex",
      sessionId: session.id,
      acpSessionId: session.acpSessionId,
      sessionMode: { requested: null, applied: null },
      selection: { ...unknownSelection, confirmedAt: expect.any(String) },
      startedAt: expect.any(String),
      finishedAt: expect.any(String),
      timing: expect.any(Object),
      reportedModelSource: "unavailable",
      status: "failed",
      exitCode: 1,
      text: `[${initialPrompt}]\n[${failed}]`,
      failure: { code: "stop_reason", stopReason: "max_tokens" },
      error: expect.stringMatching(/max_tokens/i),
    });
    await expectExchange(session, [initialPrompt, failed]);
    const final = await history(session.id);
    expect(final.messages).toMatchObject([
      { messageId: failedId, status: "delivered", turnNumber: 2 },
      { messageId: abandonedId, status: "discarded", turnNumber: null },
    ]);
    expect(final.turns).toHaveLength(2);
    expect(final.turns[1]).toMatchObject({
      number: 2,
      messageId: failedId,
      prompt: failed,
      status: "failed",
      stopReason: "max_tokens",
    });
    expect(JSON.stringify(final.turns)).not.toContain(abandoned);
    const terminal = await send(session.id, owner);
    expect(terminal.status).not.toBe(0);
    expect(terminal.out).toBe("");
    expect(terminal.err).toMatch(/session/i);
    await expectNoPromptOutsideJournal(rejected, failed, abandoned);
  },
  scaled(25_000),
);

test(
  "turns watch correlates identical prompts by their distinct queued receipts",
  async () => {
    const { running, session } = await startHeldDispatch("json");
    const prompt = "identical follow-up";
    const watch = await startCli([
      "sessions",
      "turns",
      session.id,
      "--watch",
      "--all",
    ]);
    const ids = await Promise.all(
      [1, 2].map(() => expectQueued(session.id, ["--all", "--prompt", prompt])),
    );
    expect(new Set(ids).size).toBe(2);
    const queued = await history(session.id);
    // Concurrent senders need not reach the receiver in launch order.
    const ordered: string[] = queued.messages.map(
      (message: { messageId: string }) => message.messageId,
    );
    expect([...ordered].sort()).toEqual([...ids].sort());
    expect(queued.messages).toMatchObject(
      ordered.map((messageId) => ({
        messageId,
        status: "queued",
        turnNumber: null,
      })),
    );
    expect(queued.turns).toHaveLength(1);
    expect(JSON.stringify(queued.turns)).not.toContain(prompt);
    await writeFile(release, "");
    expect((await result(running)).status).toBe(0);
    const watched = await result(watch);
    expect(watched.status).toBe(0);
    const final = JSON.parse(watched.out.trimEnd().split("\n").at(-1) ?? "");
    expect(final).toEqual(await history(session.id));
    expect(final.messages).toMatchObject(
      ordered.map((messageId, index) => ({
        messageId,
        status: "delivered",
        turnNumber: index + 2,
      })),
    );
    expect(final.turns).toHaveLength(3);
    for (const [index, messageId] of ordered.entries()) {
      expect(final.turns[index + 1]).toMatchObject({
        number: index + 2,
        prompt,
        messageId,
        status: "completed",
      });
    }
  },
  scaled(25_000),
);

test.each(["SIGTERM", "SIGKILL"] as const)(
  "%s after a queue receipt discards the message",
  async (signal) => {
    const { running, session } = await startHeldDispatch("json");
    const prompt = "acknowledged but never issued";
    const messageId = await expectQueued(session.id, [
      "--all",
      "--prompt",
      prompt,
    ]);
    running.child.kill(signal);
    await result(running);
    const final = await history(session.id);
    expect(final.messages).toMatchObject([
      { messageId, status: "discarded", turnNumber: null },
    ]);
    expect(final.turns).toHaveLength(1);
    expect(final.turns[0]).toMatchObject({
      prompt: initialPrompt,
      status: "interrupted",
    });
    expect(JSON.stringify(final.turns)).not.toContain(prompt);
    await expectExchange(session, [initialPrompt]);
  },
  scaled(15_000),
);

test(
  "dispatch --prompt-file reads the invocation directory and validates input sources",
  async () => {
    const file = "initial prompt.txt";
    const prompt = "  Führung 雨 🌧️\n\n  second line\n";
    await Promise.all([
      writeFile(join(invocation, file), prompt),
      writeFile(join(workspace, file), "wrong directory"),
      writeFile(join(invocation, "empty.txt"), "  \n"),
    ]);
    const success = await runCli(dispatch("json", "--prompt-file", file), {
      input: "stdin must not replace the file",
    });
    expect({ status: success.status, err: success.err }).toEqual({
      status: 0,
      err: "",
    });
    expect(JSON.parse(success.out)).toEqual({
      promptDelivered: true,
      callerTools: unavailableCallerTools("unsupported_transport"),
      dispatchDefaults: expect.any(Object),
      resultFile: null,
      resultFileSource: null,
      target: "codex",
      sessionId: expect.any(String),
      acpSessionId: expect.any(String),
      sessionMode: { requested: null, applied: null },
      selection: { ...unknownSelection, confirmedAt: expect.any(String) },
      startedAt: expect.any(String),
      finishedAt: expect.any(String),
      timing: expect.any(Object),
      status: "completed",
      exitCode: 0,
      reportedModelSource: "unavailable",
      text: `[${prompt}]`,
      error: null,
    });

    const [missing, empty, conflicting] = await Promise.all([
      runCli(dispatch("json", "--prompt-file", "missing.txt")),
      runCli(dispatch("json", "--prompt-file", "empty.txt"), {
        input: "stdin must not replace an empty explicit file",
      }),
      runCli(dispatch("json", "--prompt-file", file, "--prompt", "conflict")),
    ]);
    for (const [reply, message] of [
      [missing, /missing\.txt|ENOENT|read/i],
      [empty, /instruction|prompt|empty/i],
    ] as const) {
      expect(reply.status).toBe(1);
      expect(JSON.parse(reply.out)).toEqual({
        promptDelivered: false,
        dispatchDefaults: expect.any(Object),
        resultFile: null,
        resultFileSource: null,
        target: "codex",
        sessionId: null,
        acpSessionId: null,
        selection: unknownSelection,
        reportedModelSource: "unavailable",
        status: "failed",
        exitCode: 1,
        text: "",
        ...(reply === empty ? { failure: { code: "prompt_empty" } } : {}),
        error: expect.stringMatching(message),
      });
    }
    expect(conflicting.status).toBe(1);
    expect(conflicting.err).toContain("--prompt-file");
    expect(JSON.parse(conflicting.out)).toMatchObject({
      sessionId: null,
      status: "failed",
      promptDelivered: false,
      errorCode: "invalid_arguments",
      error: expect.stringContaining("--prompt-file"),
    });
    const recorded = await sessions();
    expect(recorded).toHaveLength(1);
    await expectExchange(recorded[0], [prompt]);
  },
  scaled(15_000),
);

test.each([false, true])(
  "dispatch queues exactly once on a running alias (detach=%s)",
  async (detach) => {
    const { running, session } = await startHeldDispatch(
      "json",
      "--alias",
      "review",
    );
    const flags = detach ? ["--detach"] : [];
    const rejected = await runCli(
      [
        "dispatch",
        "--session",
        session.id,
        "--request-id",
        "second",
        "--prompt",
        "do not queue",
        ...flags,
      ],
      { dispatcher: owner },
    );
    expect(rejected.status).toBe(1);
    expect(rejected.err).toContain(`sessions wait ${session.id}`);
    const args = [
      "dispatch",
      "--alias",
      "review",
      "--prompt",
      "follow-up",
      ...flags,
    ];
    const foreign = await runCli(args, {
      dispatcher: owner,
      callerSessionId: "other-conversation",
    });
    expect(foreign.status).toBe(1);
    expect(foreign.err).toContain("Supply a target");

    const queued = await runCli(args, { dispatcher: owner });
    expect(queued.status).toBe(0);
    expect(JSON.parse(queued.out)).toEqual({
      sessionId: session.id,
      status: "queued",
      messageId: messageIdMatcher,
    });
    await writeFile(release, "");
    await waitForPrompt("follow-up", running);
    expect((await result(running)).status).toBe(0);
    expect(
      (await readFile(trace, "utf8")).split(JSON.stringify("follow-up")),
    ).toHaveLength(2);
    expect(await readFile(trace, "utf8")).not.toContain("do not queue");
    expect(await sessions()).toHaveLength(1);
  },
  scaled(20_000),
);

test(
  "send and stop control the running alias in the caller's scope",
  async () => {
    const running = await startCli(
      dispatch("json", "--prompt", initialPrompt, "--alias", "review"),
      { dispatcher: owner, timeout: 45_000 },
    );
    await waitForPrompt(initialPrompt, running, 15_000);
    const [session] = await sessions();
    const send = [
      "sessions",
      "send",
      "--alias",
      "review",
      "--prompt",
      "follow-up",
    ];
    const [foreign, queued] = await Promise.all([
      runCli(send, {
        dispatcher: owner,
        callerSessionId: "other-conversation",
      }),
      runCli(send),
    ]);
    expect(foreign.status).toBe(1);
    expect(foreign.err).toContain("selected scope");
    expect(queued).toMatchObject({ status: 0, err: "" });
    expect(JSON.parse(queued.out)).toMatchObject({
      sessionId: session.id,
      status: "queued",
    });
    const stopped = await runCli(["sessions", "stop", "--alias", "review"]);
    expect(stopped).toMatchObject({ status: 0, err: "" });
    expect(JSON.parse(stopped.out)).toEqual({
      sessionId: session.id,
      status: "stopping",
    });
    expect((await result(running)).status).toBe(130);
  },
  scaled(20_000),
);

test.each(["json", "text"] as const)(
  "sessions stop interrupts the foreground process and preserves its %s output",
  async (output) => {
    await configureAdapter("partial");
    const { running, session } = await startHeldDispatch(
      output,
      "--request-id",
      "work",
    );
    const previousHome = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = state;
    const queued = [];
    try {
      for (let n = 0; n < 16; n++)
        queued.push(await sendSessionMessage(session.id, `pending ${n}`));
      await expect(sendSessionMessage(session.id, "overflow")).rejects.toThrow(
        "declined",
      );
    } finally {
      if (previousHome === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = previousHome;
    }
    const stop = ["sessions", "stop", "--request-id", "work"];
    const foreign = await runCli(stop, { dispatcher: "other" });
    expect(foreign.status).toBe(1);
    expect(foreign.out).toBe("");
    const accepted = await runCli([...stop, "--dispatcher", owner]);
    expect(accepted.status, accepted.err).toBe(0);
    expect(JSON.parse(accepted.out)).toEqual({
      sessionId: session.id,
      status: "stopping",
    });
    const ended = await result(running);
    expect(ended.status).toBe(130);
    if (output === "json") {
      expect(JSON.parse(ended.out)).toMatchObject({
        sessionId: session.id,
        status: "interrupted",
        exitCode: 130,
        text: "partial reply",
      });
    } else expect(ended.out).toBe("partial reply");
    const final = await history(session.id);
    expect(final.turns).toMatchObject([
      {
        status: "interrupted",
        response: "partial reply",
        stopReason: "cancelled",
      },
    ]);
    expect(final.messages).toMatchObject(
      queued.map((messageId) => ({
        messageId,
        status: "discarded",
        turnNumber: null,
      })),
    );
  },
  scaled(15_000),
);

test(
  "a fenced dispatch aborts its active adapter and preserves the orphan record",
  async () => {
    await configureAdapter("partial");
    const { running, session } = await startHeldDispatch("json");
    const queued = await runCli(
      ["sessions", "send", session.id, "--prompt", "hold next turn"],
      { dispatcher: owner },
    );
    expect(queued.status).toBe(0);
    const path = join(state, "sessions", `${session.id}.json`);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.owner.pidNamespace = "foreign";
    await writeFile(path, JSON.stringify(record));
    await utimes(join(state, "leases", session.id), new Date(0), new Date(0));
    const stopped = await runCli(["sessions", "stop", session.id, "--all"]);
    expect(JSON.parse(stopped.out)).toEqual({
      sessionId: session.id,
      status: "interrupted",
    });
    const orphan = await readFile(path, "utf8");
    // Starting the queued turn writes timing; its prompt would wait indefinitely.
    await writeFile(release, "");
    const ended = await result(running);
    expect(ended.status).toBe(130);
    expect(JSON.parse(ended.out)).toMatchObject({
      failure: { code: "owner_lost" },
    });
    expect(await readFile(path, "utf8")).toBe(orphan);
  },
  scaled(20_000),
);

test(
  "stop rejects a runner without the capability and preserves its completed result",
  async () => {
    const { running, session } = await startHeldDispatch("json");
    const path = join(state, "channels", `${session.id}.json`);
    const descriptor = JSON.parse(await readFile(path, "utf8"));
    delete descriptor.stopRequests;
    await writeFile(path, JSON.stringify(descriptor));
    const stop = ["sessions", "stop", session.id, "--all"];
    const unsupported = await runCli(stop);
    expect(unsupported.status).toBe(1);
    expect(unsupported.out).toBe("");
    expect(unsupported.err).toContain("does not support stop");
    await writeFile(release, "");
    expect((await result(running)).status).toBe(0);
    const completed = await runCli(stop);
    expect(completed.status).toBe(1);
    expect(completed.out).toBe("");
    expect(completed.err).toContain("is completed");
    await expectExchange(session, [initialPrompt]);
    expect((await sessions())[0]).toMatchObject({
      status: "completed",
      exitCode: 0,
    });
  },
  scaled(15_000),
);

test("external MCP servers stay attached to the runner through sessions send", async () => {
  const spec = { name: "assistant", command: node, args: [], env: [] };
  const { running, session } = await startHeldDispatch(
    "json",
    "--mcp-server",
    JSON.stringify(spec),
  );
  try {
    const sent = await runCli(
      ["sessions", "send", session.id, "--prompt", "second"],
      { dispatcher: owner },
    );
    expect(sent.status, sent.err).toBe(0);
  } finally {
    await writeFile(release, "");
  }
  expect((await result(running)).status).toBe(0);
  const events = (await readFile(trace, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.filter((e) => e.method === "session/new")).toMatchObject([
    { servers: ["assistant"], sessionId: session.acpSessionId },
  ]);
  expect(
    events.filter((e) => e.method === "session/prompt").map((e) => e.sessionId),
  ).toEqual([session.acpSessionId, session.acpSessionId]);
});
