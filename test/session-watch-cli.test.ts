import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionRecord } from "../src/contract.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/agent.ts");
const node = Bun.which("node") ?? "node";
const children: ReturnType<typeof Bun.spawn>[] = [];
let home: string;
let workspace: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-watch-cli-"));
  workspace = join(home, "workspace");
  await mkdir(workspace);
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv: [process.execPath, peer, "codex"] } },
    }),
  );
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  }
  await Promise.all(children.splice(0).map((child) => child.exited));
  await rm(home, { recursive: true, force: true });
});

async function startCli(args: string[], dispatcher?: string, input = "") {
  const files = await mkdtemp(join(home, "cli-"));
  const stdin = Bun.file(join(files, "stdin"));
  const stdout = Bun.file(join(files, "stdout"));
  const stderr = Bun.file(join(files, "stderr"));
  await Bun.write(stdin, input);
  const child = Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      ...args,
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        HOME: home,
        LOSOFT_TAUBE_HOME: join(home, "state"),
        TAUBE_DISPATCHER: dispatcher,
        TAUBE_FIXTURE_SIGNED_OUT: undefined,
      },
      timeout: scaled(15_000),
      killSignal: "SIGKILL",
      stdin,
      stdout,
      stderr,
    },
  );
  children.push(child);
  return { child, stdout, stderr };
}

type CliRun = Awaited<ReturnType<typeof startCli>>;

async function result({ child, stdout, stderr }: CliRun) {
  const status = await child.exited;
  const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
  return { status, out, err };
}

async function waitForOutput(
  { child, stdout, stderr }: CliRun,
  ready: (out: string) => boolean,
) {
  const deadline = Date.now() + 8_000;
  let out: string;
  do {
    out = await stdout.text();
    if (ready(out)) return out;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await Bun.sleep(20);
  } while (Date.now() < deadline);
  throw new Error(
    `Expected CLI output was missing. stdout=${out} stderr=${await stderr.text()}`,
  );
}

const watch = ["sessions", "watch"];
const dispatch = ["dispatch", "codex"];
const lines = (out: string) => out.trimEnd().split("\n");

test(
  "watch --once emits the registered terminal session and enforces dispatcher scope",
  async () => {
    const completed = await result(
      await startCli(dispatch, "owner", "turn usage only"),
    );
    expect(completed.status).toBe(0);
    const listed = await result(await startCli(["sessions", "--all"]));
    expect(listed.status).toBe(0);
    const { sessions }: { sessions: SessionRecord[] } = JSON.parse(listed.out);
    expect(sessions).toEqual([
      expect.objectContaining({ dispatcher: "owner", status: "completed" }),
    ]);
    const [session] = sessions;
    expect(session).not.toHaveProperty("contextWindow");
    expect(session).not.toHaveProperty("lastActivityAt");
    const once = [...watch, "--once", "--id", session.id];
    const cases: [string[], string?][] = [
      [once, "owner"],
      [[...once, "--all", "--status", "finished"]],
      [[...once, "--dispatcher", "owner"], "another"],
      [once],
      [once, "another"],
      [[...watch, "--once", "--id", crypto.randomUUID()], "owner"],
    ];
    const [mine, all, explicit, unidentified, outOfScope, unknown] =
      await Promise.all(
        cases.map(async ([args, dispatcher]) =>
          result(await startCli(args, dispatcher)),
        ),
      );
    for (const { status, out, err } of [mine, all, explicit]) {
      expect({ status, err }).toEqual({ status: 0, err: "" });
      expect(out.endsWith("\n")).toBe(true);
      expect(lines(out).map((line) => JSON.parse(line))).toEqual([
        { type: "status", session },
      ]);
    }
    expect(unidentified.err).toMatch(/dispatcher/i);
    expect(outOfScope.err).toMatch(/session/i);
    expect(unknown.err).toMatch(/session/i);
    for (const { status, out } of [unidentified, outOfScope, unknown]) {
      expect(status).not.toBe(0);
      expect(out).toBe("");
    }
  },
  scaled(25_000),
);

test.each(["completed", "running", "queued"] as const)(
  "continuous watch --id exits when the session starts %s",
  async (status) => {
    const finishedAt = "2026-01-01T00:00:01.000Z";
    const session: SessionRecord = {
      promptDelivered: null,
      id: crypto.randomUUID(),
      acpSessionId: "fixture",
      target: "codex",
      cwd: workspace,
      dispatcher: "owner",
      status,
      ...(status === "completed" && { reportedModelSource: "unavailable" }),
      queuedAt: status === "queued" ? "2026-01-01T00:00:00.000Z" : null,
      runStartedAt: status === "queued" ? null : "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: status === "completed" ? finishedAt : null,
      exitCode: status === "completed" ? 0 : null,
      selection: {
        requested: { model: null, effort: null },
        confirmed: { model: null, effort: null },
      },
    };
    const directory = join(home, "state", "sessions");
    const path = join(directory, `${session.id}.json`);
    await mkdir(directory, { recursive: true });
    await writeFile(path, JSON.stringify({ session }));

    const watching = await startCli([...watch, "--id", session.id], "owner");
    const snapshot = { type: "snapshot", sessions: [session] };
    const expected: unknown[] = [snapshot];
    if (status !== "completed") {
      const initial = await waitForOutput(watching, (out) =>
        out.includes("\n"),
      );
      expect(JSON.parse(initial)).toEqual(snapshot);
      const completed = {
        ...session,
        status: "completed",
        reportedModelSource: "unavailable",
        finishedAt,
        exitCode: 0,
      };
      const temporary = `${path}.tmp`;
      await writeFile(temporary, JSON.stringify({ session: completed }));
      await rename(temporary, path);
      expected.push({ type: "status", session: completed });
    }

    const { status: code, out, err } = await result(watching);
    expect(lines(out).map((line) => JSON.parse(line))).toEqual(expected);
    expect({ code, err }).toEqual({ code: 0, err: "" });
  },
  scaled(25_000),
);

test(
  "continuous watch emits metadata-only changes including the ACP session ID",
  async () => {
    const session = {
      promptDelivered: null,
      id: crypto.randomUUID(),
      acpSessionId: null,
      target: "codex",
      cwd: workspace,
      dispatcher: "owner",
      status: "running",
      queuedAt: null,
      runStartedAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: null,
      exitCode: null,
      contextWindow: { used: 12, size: 256 },
      selection: { requested: { model: null, effort: null } },
    };
    const directory = join(home, "state", "sessions");
    const path = join(directory, `${session.id}.json`);
    const temporary = `${path}.tmp`;
    await mkdir(directory, { recursive: true });
    await writeFile(path, JSON.stringify({ session }));

    const watching = await startCli(watch, "owner");
    const snapshot = { type: "snapshot", sessions: [session] };
    const initial = await waitForOutput(watching, (out) => out.includes("\n"));
    expect(JSON.parse(initial)).toEqual(snapshot);
    const once = await startCli(
      [...watch, "--once", "--id", session.id],
      "owner",
    );

    const withModel = {
      ...session,
      selection: { ...session.selection, confirmed: { model: "alternate" } },
    };
    const withEffort = {
      ...withModel,
      selection: {
        ...withModel.selection,
        confirmed: { ...withModel.selection.confirmed, effort: "low" },
      },
    };
    const withReportedModel = { ...withEffort, reportedModel: "actual-model" };
    const withAcpId = { ...withReportedModel, acpSessionId: "fixture" };
    const withChangedAcpId = { ...withAcpId, acpSessionId: "fixture-updated" };
    const withSetup = {
      ...withChangedAcpId,
      setup: {
        profile: "install",
        status: "running",
        durationMs: 0,
        exitCode: null,
        errorCode: null,
      },
    };
    const withDelivery = {
      ...withSetup,
      worktree: {
        path: workspace,
        changesSeq: 0,
        delivery: { mode: "host", status: "ready" },
      },
    };
    const expected: unknown[] = [snapshot];
    for (const updated of [
      withModel,
      withEffort,
      withReportedModel,
      withAcpId,
      withChangedAcpId,
      withSetup,
      withDelivery,
      {
        ...withDelivery,
        worktree: {
          ...withDelivery.worktree,
          delivery: { mode: "host", status: "fetched" },
        },
      },
    ]) {
      await writeFile(temporary, JSON.stringify({ session: updated }));
      await rename(temporary, path);
      expected.push({ type: "status", session: updated });
      const output = await waitForOutput(
        watching,
        (out) => out.split("\n").length > expected.length,
      );
      expect(lines(output).map((line) => JSON.parse(line))).toEqual(expected);
    }

    const completed = {
      ...withChangedAcpId,
      reportedModelSource: "adapter",
      status: "completed",
      finishedAt: new Date().toISOString(),
      exitCode: 0,
    };
    await writeFile(temporary, JSON.stringify({ session: completed }));
    await rename(temporary, path);
    const terminal = await result(once);
    expect({ status: terminal.status, err: terminal.err }).toEqual({
      status: 0,
      err: "",
    });
    expect(JSON.parse(terminal.out)).toEqual({
      type: "status",
      session: completed,
    });
  },
  scaled(25_000),
);

test(
  "a text burst without usage or caller events flushes after silence and at finish",
  async () => {
    const run = await startCli(dispatch, "owner", "activity burst");
    await waitForOutput(run, (out) => out === "ready");
    const watching = await startCli(watch, "owner");
    const initial = await waitForOutput(watching, (out) =>
      out.includes('"lastActivityAt"'),
    );
    const snapshot = JSON.parse(lines(initial).at(-1) ?? "");
    const first = snapshot.session ?? snapshot.sessions[0];
    expect(first.lastActivityAt).toMatch(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
    );
    expect(first.lastActivityAt).toBe(first.timing.firstOutputAt);
    const once = await startCli(
      [...watch, "--once", "--id", first.id],
      "owner",
    );
    await writeFile(join(workspace, "burst"), "");
    await waitForOutput(run, (out) => out.endsWith("quiet"));
    const idle = await waitForOutput(
      watching,
      (out) => lines(out).length > lines(initial).length,
    );
    const { session } = JSON.parse(lines(idle).at(-1) ?? "");
    expect(session).toEqual({ ...first, lastActivityAt: expect.any(String) });
    expect(Date.parse(session.lastActivityAt)).toBeGreaterThan(
      Date.parse(first.lastActivityAt),
    );
    expect(session).not.toHaveProperty("contextWindow");
    const listed = await result(await startCli(["sessions", "list"], "owner"));
    expect(JSON.parse(listed.out)).toEqual({ sessions: [session] });
    expect(await once.stdout.text()).toBe("");
    await writeFile(join(workspace, "finish-turn"), "");
    expect((await result(run)).status).toBe(0);
    const terminal = JSON.parse((await result(once)).out).session;
    expect(terminal.status).toBe("completed");
    expect(Date.parse(terminal.lastActivityAt)).toBeGreaterThan(
      Date.parse(session.lastActivityAt),
    );
    const waited = await result(
      await startCli(["sessions", "wait", first.id], "owner"),
    );
    expect(JSON.parse(waited.out).sessions[0].lastActivityAt).toBe(
      terminal.lastActivityAt,
    );
    const completed = await waitForOutput(watching, (out) =>
      out.includes('"status":"completed"'),
    );
    expect(
      lines(completed)
        .slice(lines(initial).length)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { type: "status", session },
      { type: "status", session: terminal },
    ]);
  },
  scaled(25_000),
);

test(
  "ACP cost-only changes reach continuous watch, live list and the final wait result",
  async () => {
    const run = await startCli(
      [...dispatch, "--model", "alternate"],
      "owner",
      "context window",
    );
    await waitForOutput(run, (out) => out === "ready");
    const watching = await startCli(watch, "owner");
    // The adapter can print "ready" before Taube persists prompt delivery.
    const initial = await waitForOutput(watching, (out) =>
      out.includes('"promptDelivered":true'),
    );
    const initialEvents = lines(initial).map((line) => JSON.parse(line));
    const last = initialEvents.at(-1);
    const session: SessionRecord = last.session ?? last.sessions[0];
    expect(session.status).toBe("running");
    expect(session).not.toHaveProperty("contextWindow");
    const waiting = await startCli(
      ["sessions", "wait", session.id, "--timeout-ms", "12000"],
      "owner",
    );
    const once = await startCli(
      [...watch, "--once", "--id", session.id],
      "owner",
    );

    const cost = { amount: 0, currency: "credits" };
    const expected = [...initialEvents];
    for (const [marker, reported] of [
      ["report-context", { amount: 1.25, currency: "USD" }],
      ["change-amount", { amount: 0, currency: "USD" }],
      ["change-unit", cost],
    ] as const) {
      await writeFile(join(workspace, marker), "");
      expected.push({
        type: "status",
        session: {
          ...session,
          contextWindow: { used: 0, size: 128, cost: reported },
        },
      });
      const changed = await waitForOutput(watching, (out) =>
        out.includes(JSON.stringify(reported)),
      );
      expect(lines(changed).map((line) => JSON.parse(line))).toEqual(expected);
    }
    const live = { ...session, contextWindow: { used: 0, size: 128, cost } };
    const listed = await result(await startCli(["sessions", "list"], "owner"));
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.out)).toEqual({ sessions: [live] });
    expect(await once.stdout.text()).toBe("");

    await writeFile(join(workspace, "finish-context"), "");
    expect((await result(run)).status).toBe(0);
    const finished = await result(waiting);
    expect(finished.status).toBe(0);
    const final = {
      ...session,
      contextWindow: { used: 12, size: 256, cost },
      reportedModelSource: "unavailable",
      status: "completed",
      exitCode: 0,
      finishedAt: expect.any(String),
    };
    expect(JSON.parse(finished.out)).toEqual({
      sessions: [{ ...final, turnNumber: 1 }],
    });
    const terminal = await result(once);
    expect(terminal.status).toBe(0);
    expect(JSON.parse(terminal.out)).toEqual({
      type: "status",
      session: final,
    });
    const observed = await waitForOutput(watching, (out) =>
      out.includes('"status":"completed"'),
    );
    expect(JSON.parse(lines(observed).at(-1) ?? "")).toEqual({
      type: "status",
      session: final,
    });
  },
  scaled(25_000),
);

test(
  "continuous watch emits a scoped snapshot followed by the session's status change",
  async () => {
    const [mine, theirs] = await Promise.all([
      startCli([...dispatch, "--model", "alternate"], "owner", "wait"),
      startCli(dispatch, "another", "wait"),
    ]);
    await Promise.all(
      [mine, theirs].map((run) => waitForOutput(run, (out) => out === "ready")),
    );

    const watching = await startCli(watch, "owner");
    const initial = await waitForOutput(watching, (out) => out.includes("\n"));
    const first = lines(initial).map((line) => JSON.parse(line));
    expect(first).toEqual([
      {
        type: "snapshot",
        sessions: [
          expect.objectContaining({
            dispatcher: "owner",
            status: "running",
            target: "codex",
            selection: {
              requested: { model: "alternate", effort: null },
              confirmedAt: expect.any(String),
              confirmed: { model: "alternate", effort: "low" },
            },
          }),
        ],
      },
    ]);
    const [session]: SessionRecord[] = first[0].sessions;
    const once = await startCli(
      [...watch, "--once", "--id", session.id],
      "owner",
    );
    expect(watching.child.exitCode).toBeNull();

    theirs.child.kill("SIGTERM");
    expect(await theirs.child.exited).toBe(143);
    mine.child.kill("SIGTERM");
    expect(await mine.child.exited).toBe(143);
    const changed = await waitForOutput(
      watching,
      (out) => out.split("\n").length >= 3,
    );
    const statusEvent = {
      type: "status",
      session: {
        ...session,
        status: "interrupted",
        reportedModelSource: "unavailable",
        finishedAt: expect.any(String),
        exitCode: 143,
        error: "interrupted (SIGTERM)",
      },
    };
    expect(lines(changed).map((line) => JSON.parse(line))).toEqual([
      ...first,
      statusEvent,
    ]);
    const finished = await result(once);
    expect({ status: finished.status, err: finished.err }).toEqual({
      status: 0,
      err: "",
    });
    expect(lines(finished.out).map((line) => JSON.parse(line))).toEqual([
      statusEvent,
    ]);
    expect(watching.child.exitCode).toBeNull();
    watching.child.kill("SIGTERM");
    expect((await result(watching)).err).toBe("");
  },
  scaled(25_000),
);

test(
  "watch emits one running status for a repeated mid-turn effort update",
  async () => {
    const run = await startCli(dispatch, "owner", "gated effort update");
    await waitForOutput(run, (out) => out === "ready");
    const watching = await startCli(watch, "owner");
    const initial = await waitForOutput(watching, (out) => out.endsWith("\n"));
    const snapshot = JSON.parse(initial);
    expect(snapshot.type).toBe("snapshot");
    expect(snapshot.sessions).toHaveLength(1);
    const [session] = snapshot.sessions;
    expect(session.status).toBe("running");
    expect(session.selection.confirmed).toEqual({
      model: "standard",
      effort: "low",
    });

    function changedEvents(out: string) {
      // Only parse complete NDJSON lines, including every status after the snapshot.
      return out
        .split("\n")
        .slice(1, -1)
        .map((line) => JSON.parse(line))
        .filter(
          (event) =>
            event.type === "status" &&
            event.session.id === session.id &&
            event.session.status === "running" &&
            event.session.selection?.confirmed?.effort === "high",
        );
    }
    await writeFile(join(workspace, "change-effort"), "");
    const changed = changedEvents(
      await waitForOutput(watching, (out) => changedEvents(out).length > 0),
    )[0].session.selection.confirmedAt;
    expect(Date.parse(changed)).toBeGreaterThan(
      Date.parse(session.selection.confirmedAt),
    );
    await writeFile(join(workspace, "repeat-effort"), "");
    await waitForOutput(run, (out) => out === "readyrepeated");
    const listed = await result(await startCli(["sessions", "list"], "owner"));
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.out).sessions).toEqual([
      expect.objectContaining({
        id: session.id,
        status: "running",
        selection: {
          ...session.selection,
          confirmedAt: changed,
          confirmed: { model: "standard", effort: "high" },
        },
      }),
    ]);

    await writeFile(join(workspace, "finish-turn"), "");
    expect((await result(run)).status).toBe(0);
    const final = await waitForOutput(
      watching,
      (out) => out.includes('"status":"completed"') && out.endsWith("\n"),
    );
    expect(changedEvents(final)).toHaveLength(1);
    const history = await result(
      await startCli(["sessions", "turns", session.id], "owner"),
    );
    expect(
      JSON.parse(history.out).turns[0].events.filter(
        (e: { type: string }) => e.type === "selection",
      ),
    ).toEqual([
      { type: "selection", at: changed, effort: { from: "low", to: "high" } },
    ]);
  },
  scaled(25_000),
);

const saved = {
  id: "12345678-fixture",
  requestId: "review",
  target: "codex",
  dispatcher: "owner",
  status: "completed",
  queuedAt: null,
  runStartedAt: "2020-01-01T10:00:00.000Z",
  startedAt: "2020-01-01T10:00:00.000Z",
  contextWindow: { used: 0, size: 128 },
  selection: {
    requested: { model: "requested", effort: "high" },
    confirmed: { model: "alias", effort: "low" },
  },
  reportedModel: "concrete",
  reportedModelSource: "adapter",
};

async function saveRecord(session: { id: string; [key: string]: unknown }) {
  const dir = join(home, "state", "sessions");
  const path = join(dir, `${session.id}.json`);
  await mkdir(dir, { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify({ session }));
  await rename(`${path}.tmp`, path);
  return path;
}

test.each([
  ["concrete", "adapter"],
  [undefined, "unavailable"],
])("legacy list derives source from %s", async (model, expected) => {
  await saveRecord({
    ...saved,
    reportedModel: model,
    reportedModelSource: undefined,
  });
  const run = await result(await startCli(["sessions", "list"], "owner"));
  expect(JSON.parse(run.out).sessions[0].reportedModelSource).toBe(expected);
});
test("list and watch preserve default and explicit JSON bytes", async () => {
  await saveRecord(saved);
  const projected = { ...saved, promptDelivered: null };
  const waited = await result(
    await startCli(["sessions", "wait", saved.id], "owner"),
  );
  expect(waited.status, waited.err).toBe(0);
  expect(JSON.parse(waited.out).sessions[0]).not.toHaveProperty(
    "lastActivityAt",
  );
  for (const flags of [[], ["--output", "json"]]) {
    const commands = [
      {
        args: ["sessions"],
        expected: JSON.stringify({ sessions: [projected] }, null, 2),
      },
      {
        args: [...watch, "--id", saved.id],
        expected: JSON.stringify({ type: "snapshot", sessions: [projected] }),
      },
      {
        args: [...watch, "--id", saved.id, "--once"],
        expected: JSON.stringify({ type: "status", session: projected }),
      },
    ];
    for (const { args, expected } of commands) {
      expect(
        await result(await startCli([...args, ...flags], "owner")),
      ).toEqual({
        status: 0,
        err: "",
        out: `${expected}\n`,
      });
    }
  }
});

test("text list shows filtered rows, legacy records and model fallback order", async () => {
  const { reportedModel, selection, contextWindow, requestId, ...legacy } =
    saved;
  for (const record of [
    saved,
    { ...legacy, id: "2", selection },
    { ...legacy, id: "3", selection: { requested: selection.requested } },
    { ...legacy, id: "4", status: "future-status" },
    { ...legacy, id: "5", dispatcher: "other" },
  ])
    await saveRecord(record);
  const header = "TIME ID REQUEST TARGET STATUS MODEL/EFFORT CTX USED/SIZE";
  const rows = [
    "12345678 review codex completed concrete/low ctx 0/128",
    "2 - codex completed alias/low ctx -",
    "3 - codex completed requested/high ctx -",
    "4 - codex future-status -/- ctx -",
  ].map((row) => `${saved.startedAt} ${row}`);
  for (const [command, selected] of [
    [["sessions"], rows],
    [["sessions", "list", "--status", "completed"], rows.slice(0, 3)],
  ] as const) {
    expect(
      await result(await startCli([...command, "--output", "text"], "owner")),
    ).toEqual({
      status: 0,
      err: "",
      out: [header, ...selected, ""].join("\n"),
    });
  }
});

// Monitor reads only `sessions watch` and `sessions turns`, so the list-only
// aggregate must stay out of every streamed and grouped result.
test("the empty-scope aggregate stays out of watch and group output", async () => {
  await saveRecord({
    ...saved,
    id: "foreign",
    dispatcher: "other",
    origin: { hostname: "machine-a" },
  });
  const list = await result(
    await startCli(["sessions", "list", "--dispatcher", "absent"], "owner"),
  );
  expect(list.status).toBe(0);
  expect(JSON.parse(list.out)).toEqual({
    sessions: [],
    outOfScope: { sessions: 1, remote: 1 },
  });
  // `--mine` selects the detected dispatcher, so it reports the aggregate too.
  const mine = await result(
    await startCli(["sessions", "list", "--mine"], "owner"),
  );
  expect(mine.status).toBe(0);
  expect(JSON.parse(mine.out)).toEqual({
    sessions: [],
    outOfScope: { sessions: 1, remote: 1 },
  });
  expect(mine.err.trim()).toBe(
    "1 sessions of other callers; taube sessions list --all shows them.",
  );
  const watching = await startCli(
    [...watch, "--dispatcher", "absent"],
    "owner",
  );
  const snapshot = await waitForOutput(watching, (value) =>
    value.endsWith("\n"),
  );
  expect(JSON.parse(snapshot)).toEqual({ type: "snapshot", sessions: [] });
  watching.child.kill("SIGTERM");
  const group = await result(
    await startCli(
      ["sessions", "list", "--group", "missing", "--dispatcher", "absent"],
      "owner",
    ),
  );
  expect(group).toMatchObject({ status: 1, out: "" });
  expect(group.err).toContain("Group missing was not found");
});

test("text list adds the origin header only for visible remote rows", async () => {
  await saveRecord(saved);
  await saveRecord({
    ...saved,
    id: "remote",
    status: "failed",
    origin: { hostname: "build-laptop" },
  });
  await saveRecord({
    ...saved,
    id: "hidden-id",
    requestId: "hidden-request",
    dispatcher: "other",
    origin: { hostname: "hidden-host" },
  });
  const args = ["sessions", "list", "--output", "text"];
  const header = "TIME ID REQUEST TARGET STATUS MODEL/EFFORT CTX USED/SIZE";
  const legacy = `${saved.startedAt} 12345678 review codex completed concrete/low ctx 0/128`;
  const remote = `${saved.startedAt} remote review codex failed concrete/low ctx 0/128 build-laptop`;
  expect(await result(await startCli(args, "owner"))).toEqual({
    status: 0,
    err: "",
    out: `${header} ORIGIN\n${legacy}\n${remote}\n`,
  });
  expect(
    await result(await startCli([...args, "--status", "completed"], "owner")),
  ).toEqual({ status: 0, err: "", out: `${header}\n${legacy}\n` });
  const watched = await result(
    await startCli(
      [...watch, "--output", "text", "--id", "remote", "--once"],
      "owner",
    ),
  );
  expect(watched).toEqual({
    status: 0,
    err: "",
    out: `${watched.out.split(" ")[0]}${remote.slice(saved.startedAt.length)}\n`,
  });
});

test("watch emits same-status origin changes and suppresses identical rereads", async () => {
  await saveRecord(saved);
  const watching = await startCli(watch, "owner");
  async function readEvents(lastId: string, count: number) {
    const out = await waitForOutput(
      watching,
      (value) => value.endsWith("\n") && lines(value).length >= count,
    );
    const events = lines(out).map((line) => JSON.parse(line));
    expect(events.at(-1)?.session?.id).toBe(lastId);
    return events;
  }
  const initial = await waitForOutput(watching, (value) =>
    value.endsWith("\n"),
  );
  const projected = { ...saved, promptDelivered: null };
  const expected: unknown[] = [{ type: "snapshot", sessions: [projected] }];
  expect(JSON.parse(initial)).toEqual(expected[0]);

  for (const hostname of ["first-laptop", "second-laptop", undefined]) {
    const origin = hostname ? { hostname } : undefined;
    await saveRecord({ ...saved, origin });
    expected.push({
      type: "status",
      session: hostname ? { ...projected, origin } : projected,
    });
    expect(await readEvents(saved.id, expected.length)).toEqual(expected);

    // The later-sorted record confirms that watch scanned the unchanged record.
    const marker = { ...saved, id: `scan-${expected.length}` };
    await saveRecord({ ...saved, origin });
    await saveRecord(marker);
    expected.push({
      type: "status",
      session: { ...marker, promptDelivered: null },
    });
    expect(await readEvents(marker.id, expected.length)).toEqual(expected);
  }
});

test("text watch renders snapshot rows, status, empty replacement and once", async () => {
  const path = await saveRecord(saved);
  const second = await saveRecord({ ...saved, id: "b" });
  const start = Date.now();
  function bodies(out: string) {
    return lines(out).map((line) => {
      const [utc, ...rest] = line.split(" ");
      const time = Date.parse(utc);
      expect(new Date(time).toISOString()).toBe(utc);
      expect(time).toBeGreaterThanOrEqual(start);
      expect(time).toBeLessThanOrEqual(Date.now());
      return rest.join(" ");
    });
  }
  const args = [...watch, "--output", "text", "--status", "completed"];
  const row = "12345678 review codex completed concrete/low ctx 0/128";
  const watching = await startCli(args, "owner");
  const initial = await waitForOutput(
    watching,
    (out) => out.split("\n").length >= 3,
  );
  expect(bodies(initial)).toEqual([row, row.replace("12345678", "b")]);
  await saveRecord({ ...saved, reportedModel: "updated" });
  const changed = await waitForOutput(watching, (out) =>
    out.includes("updated"),
  );
  expect(bodies(changed).slice(2)).toEqual([
    row.replace("concrete", "updated"),
  ]);
  const once = await result(
    await startCli([...args, "--once", "--id", saved.id], "owner"),
  );
  expect(once.status).toBe(0);
  expect(bodies(once.out)).toEqual([row.replace("concrete", "updated")]);
  await rm(path);
  await rm(second);
  const empty = await waitForOutput(watching, (out) =>
    out.includes("(no sessions)"),
  );
  expect(bodies(empty).at(-1)).toBe("(no sessions)");
});
