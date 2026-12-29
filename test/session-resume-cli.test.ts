import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mappedAdapter } from "../src/adapter-mode.ts";
import type { SessionRecord } from "../src/contract.ts";
import { openSessionChannel } from "../src/session-channel.ts";
import { sessionRecordName } from "../src/sessions.ts";
import { noCaller } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/resume-agent.ts");
const node = Bun.which("node") ?? "node";
const children: ReturnType<typeof Bun.spawn>[] = [];
let home: string;
let workspace: string;
let caller: string;
let state: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "taube-resume-")));
  workspace = join(home, "target workspace");
  caller = join(home, "caller");
  state = join(home, "store");
  await Promise.all([mkdir(workspace), mkdir(caller)]);
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        claude: { argv: [process.execPath, peer, "mode-from-file"] },
      },
    }),
  );
  await configure();
});
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }
  await Promise.all(children.splice(0).map((child) => child.exited));
  await rm(home, { recursive: true, force: true });
});
function configure(mode = "normal") {
  // Change the adapter's behavior while keeping the recorded launcher fixed.
  return writeFile(join(workspace, ".fixture-mode"), mode);
}
function cliEnv(initialDispatch = false) {
  return {
    ...process.env,
    ...noCaller,
    CODEX_THREAD_ID: initialDispatch ? "original" : undefined,
    CLAUDE_CODE_SESSION_ID: initialDispatch ? undefined : "follow-up",
    LOSOFT_TAUBE_HOME: state,
    GIT_CEILING_DIRECTORIES: home,
    TAUBE_DISPATCHER: "owner",
    NODE_NO_WARNINGS: "1",
  };
}
function start(
  args: string[],
  input = "",
  env: NodeJS.ProcessEnv = {},
  cwd?: string,
  timeout = 30_000,
) {
  const stdout = Bun.file(join(home, `stdout-${children.length}`));
  const stderr = Bun.file(join(home, `stderr-${children.length}`));
  const child = Bun.spawn([node, "--experimental-strip-types", cli, ...args], {
    cwd: cwd ?? (args[0] === "dispatch" ? workspace : caller),
    env: { ...cliEnv(args[0] === "dispatch"), ...env },
    stdin: new Blob([input]),
    stdout,
    stderr,
    timeout,
  });
  children.push(child);
  const result = child.exited.then(async (code) => ({
    code,
    out: await stdout.text(),
    err: await stderr.text(),
  }));
  return { child, result };
}
async function json(args: string[], input?: string, env?: NodeJS.ProcessEnv) {
  const { code, out, err } = await start(args, input, env).result;
  if (!out) throw new Error(err || `Empty result for ${args}`);
  const result = JSON.parse(out);
  expect(result.exitCode).toBe(code);
  return result;
}
function dispatch(...args: string[]) {
  return json([
    "dispatch",
    "claude",
    "--cwd",
    workspace,
    "--prompt",
    "first",
    "--output",
    "json",
    ...args,
  ]);
}
// Like dispatch, but keeps the notices Taube writes to stderr.
async function dispatchWithStderr(...args: string[]) {
  const { code, out, err } = await start([
    "dispatch",
    "claude",
    "--cwd",
    workspace,
    "--prompt",
    "first",
    "--output",
    "json",
    ...args,
  ]).result;
  if (!out) throw new Error(err || `Empty result for ${args}`);
  return { code, err, result: JSON.parse(out) };
}
function resume(...args: string[]) {
  return ["sessions", "resume", "--output", "json", ...args];
}
function continueRun(...args: string[]) {
  return ["sessions", "continue", "--output", "json", ...args];
}
async function failedDispatch(...args: string[]) {
  await configure("fail-turn");
  const source = await dispatch(...args);
  expect(source.status).toBe("failed");
  await configure();
  return source;
}
async function trace() {
  const content = await readFile(join(workspace, "trace"), "utf8");
  return content
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
async function waitFor(
  method: string,
  lastDispatcher?: string,
  timeout = 5000,
) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const event = (await trace()).find(
      (e) => e.method === method && e.dispatcher !== lastDispatcher,
    );
    if (event) return event;
    await Bun.sleep(15);
  }
  throw new Error(`Fixture did not receive ${method}`);
}
const journal = (id: string) =>
  readFile(join(state, "turns", `${id}.ndjson`), "utf8");
const record = (id: string) =>
  readFile(join(state, "sessions", `${id}.json`), "utf8");
const recordByRequest = (dispatcher: string, requestId: string) =>
  readFile(
    join(
      state,
      "sessions",
      sessionRecordName({ id: "", dispatcher, requestId }),
    ),
    "utf8",
  );

test.each([
  ["completed", "resume"],
  ["failed", "continue"],
  ["interrupted", "continue"],
])("send to a %s run prints a working %s command", async (status, action) => {
  const requestId = "review";
  const source = await dispatch("--request-id", requestId);
  const stored = JSON.parse(await recordByRequest("owner", requestId));
  stored.session.status = status;
  await writeFile(
    join(state, "sessions", sessionRecordName(stored.session)),
    JSON.stringify(stored),
  );

  const reply = await start([
    "sessions",
    "send",
    "--all",
    "--request-id",
    requestId,
  ]).result;
  expect(reply).toEqual({
    code: 1,
    out: "",
    err: `taube: Session review is ${status}.\nNext: taube sessions ${action} ${source.sessionId} --dispatcher owner.\n`,
  });
  const command = reply.err.split("\n")[1].slice("Next: taube ".length, -1);
  const next = await start(command.split(" "), "second", {
    TAUBE_DISPATCHER: "other",
  }).result;
  expect(next).toMatchObject({ code: 0, out: "second" });
});

test("send by alias suggests alias dispatch and a registration retry", async () => {
  const alias = "review job";
  const source = await dispatch("--alias", alias);
  const reply = await start(
    ["sessions", "send", "--alias", alias],
    "",
    cliEnv(true),
    workspace,
  ).result;
  expect(reply).toEqual({
    code: 1,
    out: "",
    err: `taube: Session ${alias} is completed.\nNext: taube sessions resume ${source.sessionId} --dispatcher owner or taube dispatch --alias 'review job'.\nA follow-up started just now may not have registered yet; retry in a moment.\n`,
  });
});

test.each(["failed", "interrupted", "completed"])(
  "send to an unattached or unowned %s run suggests fresh dispatch",
  async (status) => {
    const source = await dispatch();
    const stored = JSON.parse(await record(source.sessionId));
    stored.session.status = status;
    if (status === "completed") stored.session.dispatcher = null;
    else stored.session.acpSessionId = null;
    await writeFile(
      join(state, "sessions", `${source.sessionId}.json`),
      JSON.stringify(stored),
    );
    expect(
      await start(["sessions", "send", "--all", source.sessionId]).result,
    ).toEqual({
      code: 1,
      out: "",
      err: `taube: Session ${source.sessionId} is ${status}.\nNext: taube dispatch claude.\n`,
    });
  },
);

test.each(["stop", "compact"])(
  "%s keeps the terminal status error",
  async (command) => {
    const source = await dispatch();
    expect(await start(["sessions", command, source.sessionId]).result).toEqual(
      {
        code: 1,
        out: "",
        err: `taube: Session ${source.sessionId} is completed.\n`,
      },
    );
  },
);

test("dispatch reports the adapter stderr tail on initialization failure", async () => {
  await configure("broken-config");
  const { code, out, err } = await start(
    ["dispatch", "claude", "--prompt", "first", "--output", "json"],
    "",
    { TAUBE_DEBUG: undefined },
  ).result;
  expect(code).toBe(23);
  expect(JSON.parse(out)).toMatchObject({
    status: "failed",
    exitCode: 23,
    promptDelivered: false,
  });
  expect(err).toContain(
    "Cannot read adapter configuration: missing config.toml",
  );
  expect(err).not.toContain("fixture startup chatter");
  expect(Buffer.byteLength(err)).toBeLessThan(9 * 1024);
});

test("detached adapter failure leaves the registration receipt quiet", async () => {
  await configure("broken-config");
  const { code, out, err } = await start(
    ["dispatch", "claude", "--prompt", "first", "--detach"],
    "",
    { TAUBE_DEBUG: "1" },
  ).result;
  expect(code).toBe(0);
  expect(err).toBe("");
  const receipt = JSON.parse(out);
  expect(receipt.status).toBe("registered");
  const waited = await start(
    ["sessions", "wait", receipt.sessionId],
    "",
    cliEnv(true),
    workspace,
  ).result;
  expect(waited.code, waited.err).toBe(0);
  expect(JSON.parse(waited.out).sessions).toMatchObject([
    { id: receipt.sessionId, status: "failed", exitCode: 23 },
  ]);
});

test("successful resume only forwards adapter stderr in debug mode", async () => {
  await configure("noisy");
  const source = await dispatch();
  const run = (id: string, debug?: string) =>
    start(resume(id, "--prompt", "second"), "", {
      TAUBE_DEBUG: debug,
      NODE_NO_WARNINGS: undefined,
    }).result;

  const quiet = await run(source.sessionId);
  expect(quiet.code).toBe(0);
  expect(JSON.parse(quiet.out).text).toBe("second");
  expect(quiet.err).toBe("");

  const debug = await run(JSON.parse(quiet.out).sessionId, "1");
  expect(debug.code).toBe(0);
  expect(debug.err.trim()).toBe("fixture adapter diagnostic");
});

const savedSelection = { model: "fixture/v1", effort: "deep thought" };
const selectionFlags = [
  "--model",
  savedSelection.model,
  "--effort",
  savedSelection.effort,
];

test("setup text keeps its session, order and keys across new and load, excluding replay", async () => {
  await configure("selection-early-text");
  const source = await dispatch(...selectionFlags);
  const resumed = await json(resume(source.sessionId, "--prompt", "second"));
  for (const [run, prompt] of [
    [source, "first"],
    [resumed, "second"],
  ]) {
    expect(run.status).toBe("completed");
    const rows = (await journal(run.sessionId))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((row) => row.type !== "delivery");
    expect(rows[0].type).toBe("start");
    expect(rows.slice(1, -1).map((row) => [row.messageKey, row.text])).toEqual([
      ["id:opened", "opened"],
      ["id:setup", "onetwo"],
      ["id:status", "three"],
      ["id:answer", prompt],
    ]);
    expect(run.timing.firstOutputAt).toBe(rows[1].at);
    expect(run.finalResponse).toBe(prompt);
  }
});

test.each(["--session", "--alias", "resume", "continue"])(
  "%s restores confirmed selection before the next prompt",
  async (form) => {
    await configure(form === "continue" ? "selection-fail-turn" : "selection");
    const source = await dispatch(
      ...selectionFlags,
      ...(form === "--alias" ? ["--alias", "review"] : []),
    );
    expect(source.status).toBe(form === "continue" ? "failed" : "completed");
    expect(source.selection.confirmed).toEqual(savedSelection);
    expect(source.selection.confirmedAt).toEqual(expect.any(String));
    const loadMethod = form === "resume" ? "session/resume" : "session/load";
    await configure(form === "resume" ? "selection-resume-only" : "selection");
    const prompt = ["--prompt", "next"];
    const id = source.sessionId;
    const result = await json(
      form === "resume"
        ? resume(id, ...prompt)
        : form === "continue"
          ? continueRun(id, ...prompt)
          : [
              "dispatch",
              form,
              form === "--alias" ? "review" : id,
              "--output",
              "json",
              ...prompt,
            ],
    );
    expect(result).toMatchObject({
      status: "completed",
      acpSessionId: source.acpSessionId,
      resumedFromSessionId: id,
      selection: { requested: savedSelection, confirmed: savedSelection },
    });
    expect(result.selection.confirmedAt).toBe(source.selection.confirmedAt);
    const calls = await trace();
    const load = calls.findIndex((event) => event.method === loadMethod);
    expect(load).toBeGreaterThan(-1);
    expect(
      calls.slice(load).map((event) => [event.method, event.params.configId]),
    ).toEqual([
      [loadMethod, undefined],
      ["session/set_config_option", "engine"],
      ["session/set_config_option", "depth"],
      ["session/prompt", undefined],
    ]);
  },
  scaled(30_000),
);

test.each(["unsupported", "unconfirmed"])(
  "resume reports %s effort restoration without prompting",
  async (failure) => {
    await configure("selection");
    const source = await dispatch(...selectionFlags);
    await configure(`selection-${failure}`);
    const result = await json(resume(source.sessionId, "--prompt", "next"));
    expect(result).toMatchObject({
      status: "failed",
      text: "",
      selection: {
        requested: savedSelection,
        confirmed:
          failure === "unsupported"
            ? { model: savedSelection.model, effort: "low" }
            : { model: null, effort: null },
      },
    });
    expect(result.selection.confirmedAt).toBeUndefined();
    expect(result.failure).toEqual({
      code: "effort_unavailable",
      effort: savedSelection.effort,
    });
    expect(result.error).toBe(
      failure === "unsupported"
        ? 'Could not restore the source selection: The adapter does not advertise --effort "deep thought". Advertised efforts: "low".'
        : 'Could not restore the source selection: The adapter did not confirm a value while restoring the source effort "deep thought".',
    );
    const calls = await trace();
    expect(
      calls.filter((event) => event.method === "session/prompt"),
    ).toHaveLength(1);
    expect(
      JSON.parse(await record(result.sessionId)).session.selection,
    ).toEqual(result.selection);
  },
  scaled(30_000),
);

test.each(["unsupported", "unconfirmed", "auth", "model-drift"])(
  "retry preserves the restore goal after %s",
  async (mode) => {
    await configure("selection");
    const source = await dispatch(...selectionFlags);
    await configure(`selection-${mode}`);
    const first = await json(
      resume(source.sessionId, "--prompt", "first retry"),
    );
    expect(first.status).toBe("failed");
    expect(first.selection.confirmed).not.toEqual(savedSelection);
    expect(
      JSON.parse(await record(first.sessionId)).session.restoreFailed,
    ).toBe(true);
    await configure("selection-unsupported");
    const again = await json(
      continueRun(first.sessionId, "--prompt", "second retry"),
    );
    expect(again.status).toBe("failed");
    expect(again.selection).toEqual({
      requested: savedSelection,
      confirmed: { model: savedSelection.model, effort: "low" },
    });
    await configure("selection");
    const last = await json([
      "dispatch",
      "--session",
      source.sessionId,
      "--prompt",
      "recovered",
      "--output",
      "json",
    ]);
    expect(last.selection.confirmedAt >= last.startedAt).toBe(true);
    expect(last.resumedFromSessionId).toBe(again.sessionId);
    expect(last.status).toBe("completed");
    expect(last.selection.confirmed).toEqual(savedSelection);
    expect(
      JSON.parse(await record(last.sessionId)).session.restoreFailed,
    ).toBeUndefined();
    expect(
      (await trace())
        .filter((e) => e.method === "session/prompt")
        .map((e) => e.params.prompt[0].text),
    ).toEqual(["first", "recovered"]);
  },
  scaled(30_000),
);

test.each(["no saved selector", "bare setter acknowledgement"])(
  "metadata-free load fails before prompting with %s",
  async (scenario) => {
    await configure("selection");
    const source = await dispatch(...selectionFlags);
    if (scenario === "no saved selector") {
      const legacy = JSON.parse(await record(source.sessionId));
      delete legacy.session.selectionConfigIds;
      await writeFile(
        join(state, "sessions", `${source.sessionId}.json`),
        JSON.stringify(legacy),
      );
    }
    await configure("selection-no-metadata");
    const next = await json(resume(source.sessionId, "--prompt", "next"));
    expect(next.status).toBe("failed");
    expect(next.error).toContain("Could not restore");
    expect(next.selection).toEqual({
      requested: savedSelection,
      confirmed: { model: null, effort: null },
    });
    const calls = (await trace()).map((e) => e.method);
    expect(calls.slice(calls.indexOf("session/load"))).toEqual(
      scenario === "no saved selector"
        ? ["session/load"]
        : ["session/load", "session/set_config_option"],
    );
  },
  scaled(30_000),
);

test.skipIf(process.platform === "win32")(
  "continue retries the restore goal after SIGTERM interrupts effort restoration",
  async () => {
    await configure("selection");
    const source = await dispatch(...selectionFlags);
    expect(source.selection.confirmed).toEqual(savedSelection);

    await configure("selection-hang-effort");
    const { child, result } = start(
      resume(source.sessionId, "--prompt", "interrupted restore"),
    );
    const deadline = Date.now() + 10_000;
    let effortRequest: unknown;
    while (Date.now() < deadline) {
      effortRequest = (await trace()).find(
        (event) =>
          event.dispatcher !== source.sessionId &&
          event.method === "session/set_config_option" &&
          event.params.configId === "depth",
      );
      if (effortRequest) break;
      await Bun.sleep(15);
    }
    expect(effortRequest).toMatchObject({
      params: { value: savedSelection.effort },
    });
    child.kill("SIGTERM");
    const { code, out } = await result;
    const interrupted = JSON.parse(out);
    expect(code).toBe(143);
    const interruptedSelection = {
      requested: savedSelection,
      confirmed: { model: savedSelection.model, effort: "low" },
    };
    expect(interrupted).toMatchObject({
      status: "interrupted",
      exitCode: 143,
      text: "",
      selection: interruptedSelection,
    });

    await configure("selection");
    const next = await json(
      continueRun(interrupted.sessionId, "--prompt", "after interrupt"),
    );
    expect(next).toMatchObject({
      status: "completed",
      resumedFromSessionId: interrupted.sessionId,
      selection: { requested: savedSelection, confirmed: savedSelection },
    });
    expect(
      JSON.parse(await record(interrupted.sessionId)).session,
    ).toMatchObject({
      status: "interrupted",
      selection: interruptedSelection,
      restoreFailed: true,
    });
    const calls = await trace();
    expect(
      calls
        .filter((event) => event.method === "session/prompt")
        .map((event) => event.params.prompt[0].text),
    ).toEqual(["first", "after interrupt"]);
    expect(
      calls
        .filter((event) => event.dispatcher === next.sessionId)
        .map((event) => [event.method, event.params?.configId]),
    ).toEqual([
      ["initialize", undefined],
      ["session/load", undefined],
      ["session/set_config_option", "engine"],
      ["session/set_config_option", "depth"],
      ["session/prompt", undefined],
    ]);
  },
  scaled(25_000),
);

test.skipIf(process.platform === "win32")(
  "continue retries the restore goal after SIGKILL interrupts effort restoration",
  async () => {
    await configure("selection");
    const source = await dispatch(...selectionFlags);
    expect(source.selection.confirmed).toEqual(savedSelection);

    await configure("selection-hang-effort");
    const { child, result } = start(
      resume(source.sessionId, "--prompt", "killed restore"),
    );
    const deadline = Date.now() + 10_000;
    let effortRequest: { dispatcher: string } | undefined;
    while (Date.now() < deadline) {
      effortRequest = (await trace()).find(
        (event) =>
          event.dispatcher !== source.sessionId &&
          event.method === "session/set_config_option" &&
          event.params.configId === "depth",
      );
      if (effortRequest) break;
      await Bun.sleep(15);
    }
    expect(effortRequest).toMatchObject({
      params: { value: savedSelection.effort },
    });
    child.kill("SIGKILL");
    const { code, out } = await result;
    expect(code).toBe(137);
    expect(out).toBe("");
    const killed = effortRequest?.dispatcher as string;
    expect(
      JSON.parse(await record(killed)).session.selection.confirmedAt,
    ).toBeUndefined();
    expect(source.promptDelivered).toBe(true);
    expect(JSON.parse(await record(killed)).session.promptDelivered).toBe(
      false,
    );
    // The killed process could not finalize its record.
    expect(JSON.parse(await record(killed)).session).toMatchObject({
      status: "running",
      resumedFromSessionId: source.sessionId,
      selection: {
        requested: savedSelection,
        confirmed: { model: savedSelection.model, effort: "low" },
      },
    });

    await configure("selection");
    const next = await json(continueRun(killed, "--prompt", "after kill"));
    expect(next).toMatchObject({
      status: "completed",
      resumedFromSessionId: killed,
      selection: { requested: savedSelection, confirmed: savedSelection },
    });
    const calls = await trace();
    expect(
      calls
        .filter((event) => event.method === "session/prompt")
        .map((event) => event.params.prompt[0].text),
    ).toEqual(["first", "after kill"]);
    expect(
      calls
        .filter((event) => event.dispatcher === next.sessionId)
        .map((event) => [event.method, event.params?.configId]),
    ).toEqual([
      ["initialize", undefined],
      ["session/load", undefined],
      ["session/set_config_option", "engine"],
      ["session/set_config_option", "depth"],
      ["session/prompt", undefined],
    ]);
  },
  scaled(25_000),
);

test.skipIf(process.platform === "win32")(
  "continue after SIGKILL during a resumed turn uses its mid-turn selection",
  async () => {
    await configure("selection");
    const source = await dispatch();
    const initial = { model: "fixture/default", effort: "low" };
    expect(source.selection.confirmed).toEqual(initial);

    await configure("selection-change");
    const { child, result } = start(
      resume(source.sessionId, "--prompt", "hold-prompt"),
    );
    const prompt = await waitFor("session/prompt", source.sessionId);
    const killed: string = prompt.dispatcher;
    const deadline = Date.now() + 10_000;
    let session: SessionRecord | undefined;
    while (Date.now() < deadline) {
      session = JSON.parse(await record(killed)).session;
      if (session?.selection.confirmed.effort === savedSelection.effort) break;
      await Bun.sleep(15);
    }
    expect(session).toMatchObject({
      status: "running",
      selection: { requested: initial, confirmed: savedSelection },
    });
    expect(session?.restoreFailed).toBeUndefined();
    child.kill("SIGKILL");
    expect((await result).code).toBe(137);

    await configure("selection");
    const next = await json(continueRun(killed, "--prompt", "after kill"));
    expect(next).toMatchObject({
      status: "completed",
      resumedFromSessionId: killed,
      selection: { requested: savedSelection, confirmed: savedSelection },
    });
  },
  scaled(25_000),
);

test("continue after a resumed turn fails uses its mid-turn selection", async () => {
  await configure("selection");
  const source = await dispatch();
  await configure("selection-change-fail-turn");
  const turn = await json(
    resume(source.sessionId, "--prompt", "change settings"),
  );
  expect(turn.status).toBe("failed");
  expect(turn.selection).toEqual({
    confirmedAt: expect.any(String),
    requested: { model: "fixture/default", effort: "low" },
    confirmed: savedSelection,
  });
  expect(
    JSON.parse(await record(turn.sessionId)).session.restoreFailed,
  ).toBeUndefined();
  await configure("selection");
  const next = await json(
    continueRun(turn.sessionId, "--prompt", "retry turn"),
  );
  expect(next.status).toBe("completed");
  expect(next.selection).toEqual({
    confirmedAt: turn.selection.confirmedAt,
    requested: savedSelection,
    confirmed: savedSelection,
  });
});

test("resume uses the latest confirmed settings and leaves matching settings in place", async () => {
  await configure("selection-change");
  const source = await dispatch(
    "--model",
    "fixture/default",
    "--effort",
    "low",
  );
  expect(source.selection).toEqual({
    confirmedAt: expect.any(String),
    requested: { model: "fixture/default", effort: "low" },
    confirmed: savedSelection,
  });
  await configure("selection-retained");
  const result = await json(resume(source.sessionId, "--prompt", "next"));
  expect(result).toMatchObject({
    status: "completed",
    selection: { requested: savedSelection, confirmed: savedSelection },
  });
  const calls = await trace();
  const load = calls.findIndex((event) => event.method === "session/load");
  expect(calls.slice(load).map((event) => event.method)).toEqual([
    "session/load",
    "session/prompt",
  ]);
});

test("resume of a legacy record accepts the loaded selection", async () => {
  const source = await dispatch();
  const legacy = JSON.parse(await record(source.sessionId));
  delete legacy.session.selection;
  await writeFile(
    join(state, "sessions", `${source.sessionId}.json`),
    JSON.stringify(legacy),
  );
  await configure("selection");
  const result = await json(resume(source.sessionId, "--prompt", "next"));
  expect(result).toMatchObject({
    status: "completed",
    selection: {
      requested: { model: null, effort: null },
      confirmed: { model: "fixture/default", effort: "low" },
    },
  });
  expect(result.selection.confirmedAt >= result.startedAt).toBe(true);
  expect(
    (await trace()).some(
      (event) => event.method === "session/set_config_option",
    ),
  ).toBe(false);
});

test.each(["--session", "--alias", "resume", "continue"])(
  "%s inherits permission mode and allowances and records explicit overrides",
  async (form) => {
    if (form === "continue") await configure("fail-turn");
    const source = await dispatch(
      "--permission-mode",
      "caller",
      "--allow",
      "read",
      "--allow",
      "execute:node --test*",
      ...(form === "--alias" ? ["--alias", "review"] : []),
    );
    const status = form === "continue" ? "failed" : "completed";
    expect(source.status).toBe(status);
    const followUp = (id: string, ...args: string[]) => {
      const prompt = ["--prompt", "next", ...args];
      if (form === "resume") return json(resume(id, ...prompt));
      if (form === "continue") return json(continueRun(id, ...prompt));
      return json([
        "dispatch",
        form,
        form === "--alias" ? "review" : id,
        "--output",
        "json",
        ...prompt,
      ]);
    };
    const inherited = await followUp(source.sessionId);
    const overridden = await followUp(
      inherited.sessionId,
      "--permission-mode",
      "deny",
      "--allow",
      "edit",
    );
    expect(inherited.status).toBe(status);
    expect(overridden.status).toBe(status);
    const listed = await start(["sessions", "list"]).result;
    expect(listed.code, listed.err).toBe(0);
    const { sessions } = JSON.parse(listed.out);
    for (const [run, mode, parent] of [
      [source, "caller", undefined],
      [inherited, "caller", source.sessionId],
      [overridden, "deny", inherited.sessionId],
    ]) {
      expect(
        sessions.find((entry: SessionRecord) => entry.id === run.sessionId),
      ).toMatchObject({
        permissionMode: mode,
        allowances:
          mode === "deny" ? ["edit"] : ["read", "execute:node --test*"],
      });
      expect(run.resumedFromSessionId).toBe(parent);
    }
  },
  scaled(20_000),
);

test(
  "continue can answer a permission request after a caller-mode failure",
  async () => {
    const initial = await start(
      [
        "dispatch",
        "claude",
        "--detach",
        "--prompt",
        "request permission",
        "--permission-mode",
        "caller",
      ],
      "",
      cliEnv(),
    ).result;
    expect(initial.code, initial.err).toBe(0);
    const initialId = JSON.parse(initial.out).sessionId;
    async function pendingPermission(id: string) {
      const pending = await start(["sessions", "permissions", id, "--wait"])
        .result;
      expect(pending.code, pending.err).toBe(0);
      const { requests } = JSON.parse(pending.out);
      expect(requests).toHaveLength(1);
      return requests[0].requestId as string;
    }
    const first = await pendingPermission(initialId);
    for (const flag of ["--accept-edits", "--no-accept-edits", "--no-allow"]) {
      const refused = await start([
        "dispatch",
        "--session",
        initialId,
        flag,
        "--prompt",
        "queued",
      ]).result;
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("running session");
    }
    const changedAllow = await start([
      "dispatch",
      "--session",
      initialId,
      "--allow",
      "execute",
      "--prompt",
      "queued",
    ]).result;
    expect(changedAllow.code).toBe(1);
    expect(changedAllow.err).toContain(
      "Cannot change --allow for a running session.",
    );
    const conflicting = await start([
      "dispatch",
      "--session",
      initialId,
      "--prompt",
      "queued",
      "--permission-mode",
      "deny",
    ]).result;
    expect(conflicting.code).toBe(1);
    expect(conflicting.err).toContain("running session");
    const cancel = await start([
      "sessions",
      "permission",
      initialId,
      first,
      "--cancel",
    ]).result;
    expect(cancel.code, cancel.err).toBe(0);
    const failed = await start([
      "sessions",
      "wait",
      initialId,
      "--timeout-ms",
      "5000",
    ]).result;
    expect(failed.code, failed.err).toBe(0);
    expect(JSON.parse(failed.out).sessions[0]).toMatchObject({
      id: initialId,
      status: "failed",
      permissionMode: "caller",
      failure: { code: "permission_required" },
    });

    const retry = start(
      continueRun(initialId, "--prompt", "request permission"),
    );
    await waitFor("session/load", undefined, 15_000);
    const listed = await start(["sessions", "list", "--status", "running"])
      .result;
    expect(listed.code, listed.err).toBe(0);
    const { sessions } = JSON.parse(listed.out);
    expect(sessions).toHaveLength(1);
    const nextId = sessions[0].id;
    const requestId = await pendingPermission(nextId);
    const allow = await start([
      "sessions",
      "permission",
      nextId,
      requestId,
      "--option",
      "once",
    ]).result;
    expect(allow.code, allow.err).toBe(0);
    const completed = await retry.result;
    expect(completed.code, completed.err).toBe(0);
    expect(JSON.parse(completed.out)).toMatchObject({
      sessionId: nextId,
      resumedFromSessionId: initialId,
      text: "request permissionselected",
    });
  },
  scaled(45_000),
);

test(
  "follow-ups of older records without a permission mode default to deny",
  async () => {
    const source = await dispatch();
    const stored = JSON.parse(await record(source.sessionId));
    delete stored.session.permissionMode;
    await writeFile(
      join(state, "sessions", `${source.sessionId}.json`),
      JSON.stringify(stored),
    );
    const next = await json(
      resume(source.sessionId, "--prompt", "request permission"),
    );
    expect(next.failure.code).toBe("permission_required");
    expect(
      JSON.parse(await record(next.sessionId)).session.permissionMode,
    ).toBe("deny");
  },
  scaled(15_000),
);

test.each(["resume", "continue"])(
  "%s validates the invoking caller and accepts a fallback without changing the source",
  async (command) => {
    const source = await (command === "resume" ? dispatch() : failedDispatch());
    const original = await record(source.sessionId);
    const args = [
      "sessions",
      command,
      source.sessionId,
      "--prompt",
      "next",
      "--output",
      "json",
    ];
    const flags = [
      "--caller-harness",
      "grok",
      "--caller-session-id",
      "verified-by-host",
    ];
    const events = await trace();
    for (const [invalid, env, code] of [
      [[], noCaller, "caller_required"],
      [[], { CODEX_THREAD_ID: "another" }, "caller_ambiguous"],
      [flags, {}, "caller_conflict"],
      [flags.slice(2), {}, "caller_invalid"],
      [[...flags.slice(0, 3), ""], {}, "caller_invalid"],
    ] as const) {
      const failed = await json([...args, ...invalid], "", env);
      expect(failed).toMatchObject({
        status: "failed",
        sessionId: null,
        errorCode: code,
        failure: { code },
        error: expect.stringContaining("--caller-harness"),
      });
    }
    const unscoped = await json([...args, ...flags], "", {
      ...noCaller,
      TAUBE_DISPATCHER: undefined,
    });
    expect(unscoped.error).toContain("not found in the selected scope");
    expect(await trace()).toEqual(events);
    expect(await readdir(join(state, "sessions"))).toEqual([
      `${source.sessionId}.json`,
    ]);
    const child = await json([...args, ...flags], "", {
      CLAUDE_CODE_SESSION_ID: "",
    });
    expect(child.status).toBe("completed");
    expect(JSON.parse(await record(child.sessionId)).session).toMatchObject({
      caller: {
        host: "grok",
        conversationId: "verified-by-host",
        source: "provided",
      },
      dispatcher: "owner",
      cwd: workspace,
      dispatcherCwd: caller,
      resumedFromSessionId: source.sessionId,
    });
    expect(await record(source.sessionId)).toBe(original);
  },
  scaled(30_000),
);

test.each(["resume", "continue"])(
  "%s works for an opaque caller without an ambient dispatcher",
  async (command) => {
    const env = { ...noCaller, TAUBE_DISPATCHER: undefined };
    const identity = [
      "--caller-harness",
      "opencode",
      "--caller-session-id",
      "opaque:thread/42",
    ];
    const dispatcher = "opencode:opaque:thread/42";
    const dispatchArgs = [
      "dispatch",
      "claude",
      "--prompt",
      "first",
      "--request-id",
      "job",
      "--output",
      "json",
    ];
    if (command === "continue") await configure("fail-turn");
    expect((await json(dispatchArgs, "", env)).errorCode).toBe(
      "caller_required",
    );
    const source = await json([...dispatchArgs, ...identity], "", env);
    expect(source.status).toBe(command === "resume" ? "completed" : "failed");
    expect(
      JSON.parse(await recordByRequest(dispatcher, "job")).session,
    ).toMatchObject({
      id: source.sessionId,
      dispatcher,
      caller: {
        host: "opencode",
        conversationId: "opaque:thread/42",
        source: "provided",
      },
    });
    const lookup = await start(
      ["sessions", "list", "--dispatcher", dispatcher],
      "",
      env,
    ).result;
    expect(lookup.code).toBe(0);
    expect(
      JSON.parse(lookup.out).sessions.map(
        (session: SessionRecord) => session.id,
      ),
    ).toEqual([source.sessionId]);
    await configure();
    const args = [
      "sessions",
      command,
      "--request-id",
      "job",
      "--prompt",
      "next",
      "--output",
      "json",
    ];
    expect((await json(args, "", env)).errorCode).toBe("caller_required");
    const events = await trace();
    for (const extra of [
      ["--caller-harness", "opencode", "--caller-session-id", "foreign"],
      [...identity, "--dispatcher", ` ${dispatcher} `],
    ]) {
      expect((await json([...args, ...extra], "", env)).error).toContain(
        "not found in the selected scope",
      );
    }
    expect(await trace()).toEqual(events);
    const child = await json([...args, ...identity], "", env);
    expect(child).toMatchObject({
      status: "completed",
      resumedFromSessionId: source.sessionId,
      acpSessionId: source.acpSessionId,
    });
    expect(JSON.parse(await record(child.sessionId)).session).toMatchObject({
      dispatcher,
      caller: {
        host: "opencode",
        conversationId: "opaque:thread/42",
        source: "provided",
      },
    });
    expect(await readdir(join(state, "sessions"))).toHaveLength(2);
  },
  scaled(15000),
);

test.each(["resume", "continue"])(
  "%s loads in a fresh adapter, links the child and journals only its prompt",
  async (command) => {
    const requestId = "../a request";
    const source = await (command === "resume" ? dispatch : failedDispatch)(
      "--request-id",
      requestId,
    );
    const path = join(
      state,
      "sessions",
      sessionRecordName({
        id: source.sessionId,
        dispatcher: "owner",
        requestId,
      }),
    );
    const before = await Promise.all([
      readFile(path, "utf8"),
      journal(source.sessionId),
    ]);
    expect(JSON.parse(before[0]).session.caller).toEqual({
      host: "codex",
      conversationId: "original",
      source: "detected",
    });
    const prompt = "  next\nturn 🌿\n";
    await writeFile(join(caller, "prompt.txt"), prompt);
    const call = [
      "sessions",
      command,
      "--output",
      "json",
      "--request-id",
      requestId,
      "--prompt-file",
      "prompt.txt",
    ];
    const child = await json(call);
    expect(child).toMatchObject({
      text: prompt,
      status: "completed",
      resumedFromSessionId: source.sessionId,
      acpSessionId: source.acpSessionId,
      target: "claude",
    });
    expect(child.sessionId).not.toBe(source.sessionId);
    const { session }: { session: SessionRecord } = JSON.parse(
      await record(child.sessionId),
    );
    expect(session).toMatchObject({
      dispatcher: "owner",
      caller: {
        host: "claude",
        conversationId: "follow-up",
        source: "detected",
      },
      dispatcherCwd: caller,
      dispatcherProject: caller,
      cwd: workspace,
      resumedFromSessionId: source.sessionId,
      acpSessionId: source.acpSessionId,
      status: "completed",
    });
    expect(session.requestId).toBeUndefined();
    const events = await trace();
    expect(events.map((e) => e.method)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "initialize",
      "session/load",
      "session/prompt",
    ]);
    expect(events[4]).toMatchObject({
      dispatcher: child.sessionId,
      cwd: workspace,
      params: {
        sessionId: source.acpSessionId,
        cwd: workspace,
        mcpServers: [],
      },
    });
    expect(events[4].pid).not.toEqual(events[1].pid);
    expect(events[5].params.sessionId).toBe(source.acpSessionId);
    const entries = (await journal(child.sessionId))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(entries).toMatchObject([
      ...[false, null, true].map((promptDelivered) => ({
        type: "delivery",
        promptDelivered,
      })),
      { type: "start", number: 1, prompt },
      { type: "text", text: prompt },
      { type: "end", status: "completed" },
    ]);
    expect(
      await Promise.all([readFile(path, "utf8"), journal(source.sessionId)]),
    ).toEqual(before);
    const stale = await json(call);
    expect(stale).toMatchObject({
      status: "failed",
      sessionId: null,
      error: expect.stringContaining(child.sessionId),
    });
    expect(await trace()).toEqual(events);
    const next = await start(["sessions", "resume", child.sessionId], "third")
      .result;
    expect(next).toMatchObject({ code: 0, out: "third" });
  },
  scaled(20_000),
);

test.each(["unsupported", "missing", "method-missing", "dispatch-unsupported"])(
  "%s load fails before prompting and allows retry",
  async (mode) => {
    const source = await dispatch();
    await configure(mode === "dispatch-unsupported" ? "unsupported" : mode);
    const call =
      mode === "dispatch-unsupported"
        ? [
            "dispatch",
            "--session",
            source.sessionId,
            "--output",
            "json",
            "--prompt",
            "second",
          ]
        : resume(source.sessionId, "--prompt", "second");
    const byRequest = mode === "dispatch-unsupported";
    const requestId = "unsupported-opening";
    const failed = await json(
      byRequest ? [...call, "--request-id", requestId] : call,
    );
    expect(failed).toMatchObject({
      status: "failed",
      text: "",
      resumedFromSessionId: source.sessionId,
    });
    expect(failed.failure).toEqual(
      mode.endsWith("unsupported")
        ? { code: "load_unsupported" }
        : mode === "method-missing"
          ? { code: "load_unsupported", acpErrorCode: -32601 }
          : undefined,
    );
    expect(JSON.parse(await journal(failed.sessionId))).toMatchObject({
      type: "delivery",
      promptDelivered: false,
      ...(byRequest ? { requestId } : {}),
    });
    if (byRequest) {
      const stored = JSON.parse(
        await recordByRequest("owner", requestId),
      ).session;
      expect(stored).toMatchObject({
        id: failed.sessionId,
        resumedFromSessionId: source.sessionId,
        status: "failed",
      });
    }
    expect(failed.promptDelivered).toBe(false);
    expect((await trace()).slice(3).map((e) => e.method)).toEqual(
      mode.endsWith("unsupported")
        ? ["initialize"]
        : ["initialize", "session/load"],
    );
    await configure();
    expect((await json(call)).status).toBe("completed");
  },
  scaled(20_000),
);

test(
  "rejects foreign, missing, running and unattached sources before spawning",
  async () => {
    const source = await dispatch();
    const call = resume(source.sessionId, "--prompt", "second");
    const events = await trace();
    expect((await json([...call, "--dispatcher", "other"])).error).toMatch(
      /not found in the selected scope/,
    );
    expect(
      (await json(resume("--request-id", "missing", "--prompt", "x"))).error,
    ).toMatch(/not found/);
    const stored = JSON.parse(await record(source.sessionId));
    const path = join(state, "sessions", `${source.sessionId}.json`);
    for (const status of ["running", "interrupted", "failed"]) {
      await writeFile(
        path,
        JSON.stringify({ session: { ...stored.session, status } }),
      );
      expect((await json(call)).error).toContain(`is ${status}`);
    }
    await writeFile(
      path,
      JSON.stringify({ session: { ...stored.session, acpSessionId: null } }),
    );
    expect((await json(call)).error).toContain("no ACP session ID");
    expect(await trace()).toEqual(events);
  },
  scaled(20_000),
);

test(
  "native lock precedes spawn across source aliases and releases on a pre-prompt crash",
  async () => {
    const source = await dispatch();
    const alias = await failedDispatch("--dispatcher", "other");
    await configure("hold-load");
    const held = start(resume(source.sessionId, "--prompt", "hold"));
    await waitFor("session/load");
    const events = await trace();
    const call = continueRun(
      alias.sessionId,
      "--dispatcher",
      "other",
      "--prompt",
      "retry",
    );
    const busy = await json(call);
    expect(busy).toMatchObject({
      status: "failed",
      sessionId: null,
      error: expect.stringMatching(/another resume is active/i),
    });
    expect(await trace()).toEqual(events);
    held.child.kill("SIGKILL");
    await held.result;
    await configure();
    expect((await json(call)).status).toBe("completed");
  },
  scaled(25_000),
);

test(
  "a crash after prompt delivery prevents retry from the previous checkpoint",
  async () => {
    const source = await dispatch();
    const held = start(resume(source.sessionId, "--prompt", "hold-prompt"));
    await waitFor("session/prompt", source.sessionId);
    held.child.kill("SIGKILL");
    await held.result;
    const events = await trace();
    expect(
      (await json(resume(source.sessionId, "--prompt", "retry"))).status,
    ).toBe("failed");
    expect(await trace()).toEqual(events);
    const history = await start(["sessions", "list", "--mine"]).result;
    const interrupted = JSON.parse(history.out).sessions.find(
      (entry: SessionRecord) => entry.resumedFromSessionId === source.sessionId,
    );
    expect(interrupted.status).toBe("interrupted");
    const continued = await json(continueRun(interrupted.id));
    expect(continued).toMatchObject({
      status: "completed",
      resumedFromSessionId: interrupted.id,
      acpSessionId: source.acpSessionId,
      text: expect.stringMatching(/check.*partial work/i),
    });
  },
  scaled(20_000),
);

test(
  "continue rejects ineligible sources and ambiguous selectors before spawning",
  async () => {
    const source = await failedDispatch();
    const events = await trace();
    for (const selectors of [
      [],
      [source.sessionId, "--request-id", "name"],
      ["--request-id", "a", "--request-id", "b"],
    ]) {
      expect((await json(continueRun(...selectors))).error).toContain("Usage");
    }
    expect(
      (await json(continueRun(source.sessionId, "--dispatcher", "other")))
        .error,
    ).toContain("not found");
    expect((await json(continueRun("missing"))).error).toContain("not found");
    expect((await json(resume(source.sessionId))).error).toContain("is failed");
    const path = join(state, "sessions", `${source.sessionId}.json`);
    const { session } = JSON.parse(await record(source.sessionId));
    for (const status of ["running", "completed"]) {
      await writeFile(
        path,
        JSON.stringify({ session: { ...session, status } }),
      );
      expect((await json(continueRun(source.sessionId))).error).toContain(
        `is ${status}`,
      );
    }
    await writeFile(
      path,
      JSON.stringify({ session: { ...session, acpSessionId: null } }),
    );
    expect((await json(continueRun(source.sessionId))).error).toContain(
      "no ACP session ID",
    );
    expect(await trace()).toEqual(events);
  },
  scaled(20_000),
);

test.each(["unsupported", "missing"])(
  "continue reports %s native load and permits retry with piped input",
  async (mode) => {
    const source = await failedDispatch();
    await configure(mode);
    const call = continueRun(source.sessionId);
    const failed = await json(call);
    expect(failed).toMatchObject({
      status: "failed",
      resumedFromSessionId: source.sessionId,
      acpSessionId: null,
    });
    expect((await trace()).slice(3).map((e) => e.method)).toEqual(
      mode.endsWith("unsupported")
        ? ["initialize"]
        : ["initialize", "session/load"],
    );
    await configure();
    const prompt = "  inspect partial changes\nthen finish 🌿\n";
    expect(await json(call, prompt)).toMatchObject({
      status: "completed",
      text: prompt,
    });
  },
  scaled(20_000),
);

test(
  "continue validates explicit prompts and defaults on blank stdin",
  async () => {
    const source = await failedDispatch();
    const call = continueRun(source.sessionId, "--mine");
    expect((await json([...call, "--prompt", " "])).error).toContain(
      "non-empty instruction",
    );
    await writeFile(join(caller, "empty.txt"), "");
    expect(
      (await json([...call, "--prompt-file", "empty.txt"])).error,
    ).toContain("non-empty instruction");
    expect(
      (await json([...call, "--prompt", "x", "--prompt-file", "empty.txt"]))
        .error,
    ).toContain("Choose either");
    expect(await json(call, "  \n")).toMatchObject({
      status: "completed",
      text: expect.stringMatching(/check.*partial work/i),
    });
  },
  scaled(20_000),
);

test("continue sends the default on an open terminal without waiting for input", async () => {
  const source = await failedDispatch();
  const child = Bun.spawn(
    [node, "--experimental-strip-types", cli, ...continueRun(source.sessionId)],
    {
      env: cliEnv(),
      cwd: caller,
      terminal: { data() {} },
      timeout: scaled(4000),
    },
  );
  children.push(child);
  try {
    expect(await child.exited).toBe(0);
    const events = await trace();
    expect(events.at(-1)).toMatchObject({
      method: "session/prompt",
      params: {
        prompt: [
          { type: "text", text: expect.stringMatching(/check.*partial work/i) },
        ],
      },
    });
  } finally {
    child.terminal?.close();
  }
});

test(
  "dispatch creates a missing alias and follows its latest native run",
  async () => {
    const followUp = (selector: string[], prompt: string) =>
      json(["dispatch", ...selector, "--prompt", prompt, "--output", "json"]);
    const initial = await followUp(["claude", "--alias", "review"], "first");
    expect(initial).toMatchObject({ status: "completed", requestId: "review" });

    const resumed = await followUp(["--alias", "review"], "second");
    expect(resumed).toMatchObject({
      status: "completed",
      resumedFromSessionId: initial.sessionId,
      acpSessionId: initial.acpSessionId,
    });
    const third = await followUp(
      ["--session", initial.sessionId, "--request-id", "third-turn"],
      "third",
    );
    expect(third).toMatchObject({
      status: "completed",
      requestId: "third-turn",
      resumedFromSessionId: resumed.sessionId,
      acpSessionId: initial.acpSessionId,
    });
    const events = await trace();
    expect(
      events.filter((event) => event.method === "session/new"),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.method === "session/load"),
    ).toHaveLength(2);
    const mismatch = await start([
      "dispatch",
      "codex",
      "--alias",
      "review",
      "--prompt",
      "wrong",
    ]).result;
    expect(mismatch.code).toBe(1);
    expect(mismatch.err).toContain("uses claude");
    const missing = await start([
      "dispatch",
      "--alias",
      "other",
      "--prompt",
      "no target",
    ]).result;
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Supply a target");
  },
  scaled(20_000),
);

test(
  "send by alias queues on a continuation while its adapter loads",
  async () => {
    const selector = ["--alias", "review"];
    const parent = await json([
      "dispatch",
      "claude",
      ...selector,
      "--prompt",
      "first",
      "--output",
      "json",
    ]);
    expect(parent.status).toBe("completed");

    await configure("hold-load");
    const held = start(
      ["dispatch", ...selector, "--prompt", "hold"],
      "",
      {},
      workspace,
      45_000,
    );
    await waitFor("session/load", undefined, 15_000);
    const inProject = (args: string[]) =>
      start(["sessions", ...args], "", cliEnv(true), workspace).result;
    const running = await inProject(["list", "--status", "running"]);
    expect(running.code, running.err).toBe(0);
    const [continuation] = JSON.parse(running.out).sessions;
    expect(continuation).toMatchObject({
      resumedFromSessionId: parent.sessionId,
      acpSessionId: null,
    });

    const queued = await inProject([
      "send",
      ...selector,
      "--prompt",
      "follow-up",
    ]);
    expect(queued.code, queued.err).toBe(0);
    expect(JSON.parse(queued.out)).toMatchObject({
      sessionId: continuation.id,
      status: "queued",
    });
    held.child.kill("SIGKILL");
    await held.result;
  },
  scaled(20_000),
);

test.each(["alias", "parent ID"])(
  "alias recovery after a failed load retried by %s",
  async (retryBy) => {
    const followUp = (selector: string[], prompt: string) =>
      json(["dispatch", ...selector, "--prompt", prompt, "--output", "json"]);
    const alias = ["--alias", "review"];
    const parent = await followUp(["claude", ...alias], "first");
    expect(parent.status).toBe("completed");

    await configure("missing");
    const failed = await followUp(alias, "failed load");
    expect(failed).toMatchObject({
      status: "failed",
      resumedFromSessionId: parent.sessionId,
    });
    const readAlias = async () => {
      const { code, out, err } = await start(
        ["sessions", "wait", ...alias],
        "",
        cliEnv(true),
        workspace,
      ).result;
      expect(code, err).toBe(0);
      return JSON.parse(out);
    };
    expect((await readAlias()).sessions).toMatchObject([
      { id: failed.sessionId, status: "failed", acpSessionId: null },
    ]);

    await configure();
    const retry = await followUp(
      retryBy === "alias" ? alias : ["--session", parent.sessionId],
      "retry",
    );
    expect(retry).toMatchObject({
      status: "completed",
      resumedFromSessionId: parent.sessionId,
      acpSessionId: parent.acpSessionId,
    });
    expect((await readAlias()).sessions).toMatchObject([
      { id: retry.sessionId, status: "completed" },
    ]);
    expect(await followUp(alias, "after retry")).toMatchObject({
      status: "completed",
      resumedFromSessionId: retry.sessionId,
    });
  },
  scaled(20_000),
);

test(
  "the same alias can start separate conversations by caller and project",
  async () => {
    await configure("unique");
    const args = [
      "dispatch",
      "claude",
      "--cwd",
      workspace,
      "--alias",
      "review",
      "--prompt",
      "first",
      "--output",
      "json",
    ];
    const results = await Promise.all([
      start(args).result,
      start(args, "", { CODEX_THREAD_ID: "another-caller" }).result,
      start(args, "", {}, caller).result,
    ]);
    const ids = results.map(({ code, out, err }) => {
      expect({ code, err }).toEqual({ code: 0, err: "" });
      return JSON.parse(out).sessionId;
    });
    expect(new Set(ids).size).toBe(3);
    for (const [index, env, cwd] of [
      [0, {}, workspace],
      [1, { CODEX_THREAD_ID: "another-caller" }, workspace],
      [2, {}, caller],
    ] as const) {
      const followUp = await start(
        [
          "dispatch",
          "--alias",
          "review",
          "--prompt",
          "next",
          "--output",
          "json",
        ],
        "",
        env,
        cwd,
      ).result;
      expect({ code: followUp.code, err: followUp.err }).toEqual({
        code: 0,
        err: "",
      });
      expect(JSON.parse(followUp.out).resumedFromSessionId).toBe(ids[index]);
    }
  },
  scaled(20_000),
);

test(
  "user target probes, dispatches and loads the native session in scope",
  async () => {
    await mkdir(state);
    const argv = [
      process.execPath,
      peer,
      "catalog",
      "",
      "$HOME",
      "a 'quoted' argument",
    ];
    await writeFile(
      join(state, "config.json"),
      JSON.stringify({ agents: { lab: { argv } } }),
    );
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { lab: { argv: ["wrong-project-command"] }, other: { argv } },
      }),
    );
    const plain = await start(["surfaces"], "", {}, workspace).result;
    expect(
      JSON.parse(plain.out).targets.map((entry: { id: string }) => entry.id),
    ).toEqual(["codex", "claude", "grok", "lab"]);
    expect(await readdir(workspace)).not.toContain("trace");
    const probe = await start([
      "surfaces",
      "lab",
      "--models",
      "--cwd",
      workspace,
    ]).result;
    expect(JSON.parse(probe.out).targets).toMatchObject([
      {
        id: "lab",
        launcher: { source: "user-config" },
        modelIds: ["fixture/v1"],
        effortOption: "depth",
        effortIds: ["deep thought"],
        modeIds: null,
        commandNames: ["inspect"],
        agentCapabilities: { loadSession: true },
      },
    ]);
    const source = await json([
      "dispatch",
      "lab",
      "--model",
      "fixture/v1",
      "--effort",
      "deep thought",
      "--prompt",
      "first",
      "--output",
      "json",
    ]);
    expect(source).toMatchObject({
      target: "lab",
      status: "completed",
      text: "first",
      selection: { confirmed: { model: "fixture/v1", effort: "deep thought" } },
    });
    const denied = await json(
      resume(source.sessionId, "--dispatcher", "different", "--prompt", "next"),
    );
    expect(denied.error).toContain("selected scope");
    const next = await json(resume(source.sessionId, "--prompt", "next"));
    expect(next).toMatchObject({
      target: "lab",
      status: "completed",
      acpSessionId: source.acpSessionId,
      text: "next",
    });
    const calls = await trace();
    expect(next.selection.confirmed).toEqual(savedSelection);
    const loaded = calls.findIndex((e) => e.method === "session/load");
    expect(
      calls.slice(loaded).map((e) => [e.method, e.params.configId]),
    ).toEqual([
      ["session/load", undefined],
      ["session/set_config_option", "engine"],
      ["session/prompt", undefined],
    ]);
    expect(
      calls.every(
        (e) =>
          JSON.stringify(e.argv) === JSON.stringify(argv.slice(2)) &&
          e.cwd === workspace,
      ),
    ).toBe(true);
  },
  scaled(15000),
);

test(
  "configured adapter advertising only session/resume handles a scoped follow-up",
  async () => {
    await mkdir(state);
    await writeFile(
      join(state, "config.json"),
      JSON.stringify({
        agents: { lab: { argv: [process.execPath, peer, "resume-only"] } },
      }),
    );
    const source = await json([
      "dispatch",
      "lab",
      "--prompt",
      "first",
      "--output",
      "json",
    ]);
    const next = await json([
      "dispatch",
      "--session",
      source.sessionId,
      "--prompt",
      "follow-up",
      "--output",
      "json",
    ]);
    expect(next).toMatchObject({
      status: "completed",
      text: "follow-up",
      acpSessionId: source.acpSessionId,
    });
    expect((await trace()).map((event) => event.method)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "initialize",
      "session/resume",
      "session/prompt",
    ]);
  },
  scaled(15000),
);

test(
  "a follow-up keeps the source run's interruptNote, not the current config",
  async () => {
    await mkdir(state);
    const configure = (interruptNote: boolean) =>
      writeFile(
        join(state, "config.json"),
        JSON.stringify({
          agents: { lab: { argv: [process.execPath, peer, "resume-only"] } },
          defaults: { interruptNote },
        }),
      );
    const stored = async (id: string) =>
      JSON.parse(await readFile(join(state, "sessions", `${id}.json`), "utf8"))
        .session;
    await configure(false);
    const source = await json([
      "dispatch",
      "lab",
      "--prompt",
      "first",
      "--output",
      "json",
    ]);
    expect(source.dispatchDefaults).toMatchObject({
      values: { interruptNote: false },
      sources: { interruptNote: "defaults" },
    });
    expect((await stored(source.sessionId)).interruptNote).toBe(false);
    await configure(true);
    const next = await json([
      "dispatch",
      "--session",
      source.sessionId,
      "--prompt",
      "follow-up",
      "--output",
      "json",
    ]);
    expect(next.dispatchDefaults.values.interruptNote).toBe(false);
    expect((await stored(next.sessionId)).interruptNote).toBe(false);
  },
  scaled(15000),
);

test("detached follow-up retries deliver one turn to the original conversation", async () => {
  await configure("unique");
  const source = await dispatch();
  const args = [
    "dispatch",
    "--session",
    source.sessionId,
    "--detach",
    "--request-id",
    "follow-retry",
    "--prompt",
    "one follow-up",
  ];
  const retry = async () => {
    const result = await start(args).result;
    expect(result.code, result.err).toBe(0);
    return JSON.parse(result.out);
  };
  const [first, second] = await Promise.all([retry(), retry()]);
  expect(second).toEqual(first);
  expect(first.resumedFromSessionId).toBe(source.sessionId);
  const completed = await start(
    ["sessions", "wait", "--request-id", "follow-retry", "--include-response"],
    "",
    cliEnv(true),
  ).result;
  expect(completed.code, completed.err).toBe(0);
  expect(JSON.parse(completed.out).sessions).toMatchObject([
    {
      id: first.sessionId,
      acpSessionId: source.acpSessionId,
      status: "completed",
      response: "one follow-up",
    },
  ]);
  expect(await retry()).toEqual(first);
  await rm(join(state, "sessions", `${source.sessionId}.json`));
  expect(await retry()).toEqual(first);
  const events = await trace();
  expect(events.filter(({ method }) => method === "session/load")).toHaveLength(
    1,
  );
  expect(
    events.filter(({ method }) => method === "session/prompt"),
  ).toHaveLength(2);
  const reuse = await start(
    args.map((arg) => (arg === source.sessionId ? first.sessionId : arg)),
  ).result;
  expect(reuse.code).toBe(1);
  expect(JSON.parse(reuse.out)).toMatchObject({
    sessionId: null,
    failure: { code: "request_id_conflict" },
  });
});

test.each(["--request-id", "--alias"])(
  "one wait collects two detached follow-ups by %s",
  async (selector) => {
    await configure("unique");
    const names = ["alpha", "beta"];
    const receipts = await Promise.all(
      names.map(async (name) => {
        const byAlias = selector === "--alias";
        const source = await dispatch(...(byAlias ? ["--alias", name] : []));
        expect(source.status).toBe("completed");
        const flags = byAlias
          ? ["--alias", name]
          : ["--session", source.sessionId, "--request-id", name];
        const launch = await start([
          "dispatch",
          ...flags,
          "--detach",
          "--permission-mode",
          "caller",
          "--prompt",
          "request permission",
        ]).result;
        expect(launch.code, launch.err).toBe(0);
        const receipt = JSON.parse(launch.out);
        expect(receipt).toEqual({
          dispatchDefaults: expect.objectContaining({
            values: expect.objectContaining({ permissionMode: "caller" }),
            sources: expect.objectContaining({
              permissionMode: "cli",
              output: "builtin",
            }),
          }),
          sessionId: expect.any(String),
          resumedFromSessionId: source.sessionId,
          requestId: byAlias ? null : name,
          target: "claude",
          dispatcher: "owner",
          status: "registered",
          resultFile: null,
          resultFileSource: null,
        });
        expect(receipt.sessionId).not.toBe(source.sessionId);
        if (!byAlias)
          expect(
            JSON.parse(await recordByRequest("owner", name)).session.id,
          ).toBe(receipt.sessionId);
        return receipt;
      }),
    );
    const sessions = async (...args: string[]) => {
      const result = await start(
        ["sessions", ...args],
        "",
        cliEnv(true),
        workspace,
      ).result;
      expect(result.code, result.err).toBe(0);
      return JSON.parse(result.out);
    };
    // Both workers have registered before either can finish its permission-gated turn.
    await Promise.all(
      receipts.map(async ({ sessionId }) => {
        const { requests } = await sessions("permissions", sessionId, "--wait");
        await sessions(
          "permission",
          sessionId,
          requests[0].requestId,
          "--option",
          "once",
        );
      }),
    );
    const waited = await sessions(
      "wait",
      ...names.flatMap((name) => [selector, name]),
      "--include-response",
      "--timeout-ms",
      "5000",
    );
    expect(waited.sessions).toHaveLength(2);
    for (const receipt of receipts)
      expect(waited.sessions).toContainEqual(
        expect.objectContaining({
          id: receipt.sessionId,
          status: "completed",
          response: "request permissionselected",
        }),
      );
  },
  scaled(30_000),
);

test("follow-ups reject new-conversation options and alias with request ID", async () => {
  const parent = await dispatch("--alias", "review");
  for (const selector of [
    ["--alias", "review"],
    ["--session", parent.sessionId],
  ]) {
    for (const flag of [
      ["--cwd", "."],
      ["--model", "m"],
      ["--effort", "high"],
      ["--session-mode", "act"],
    ]) {
      const result = await start([
        "dispatch",
        ...selector,
        ...flag,
        "--prompt",
        "test",
      ]).result;
      expect(result.code).toBe(1);
      expect(result.err.trim()).toBe(
        "taube: --cwd, --model, --effort and --session-mode apply only to a new conversation.",
      );
    }
  }
  const conflict = await start([
    "dispatch",
    "--alias",
    "review",
    "--request-id",
    "second",
    "--prompt",
    "test",
  ]).result;
  expect(conflict.code).toBe(1);
  expect(conflict.err).toContain("no --request-id");
});

test.each(["refused", "unknown"])(
  "detached queue race with %s delivery",
  async (delivery) => {
    const { sessionId } = await dispatch();
    const path = join(state, "sessions", `${sessionId}.json`);
    const terminal = await record(sessionId);
    const { session } = JSON.parse(terminal);
    await writeFile(
      path,
      JSON.stringify({ session: { ...session, status: "running" } }),
    );
    const previous = process.env.LOSOFT_TAUBE_HOME;
    process.env.LOSOFT_TAUBE_HOME = state;
    const received: string[] = [];
    const channel = await openSessionChannel(sessionId, async (request) => {
      if (request.type === "message") received.push(request.text);
      await writeFile(path, terminal);
      if (delivery === "unknown") throw new Error("Drop receipt");
      return false;
    }).finally(() => {
      if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
      else process.env.LOSOFT_TAUBE_HOME = previous;
    });
    try {
      const reply = await start([
        "dispatch",
        "--session",
        sessionId,
        "--detach",
        "--output",
        "json",
        "--prompt",
        "second",
      ]).result;
      expect(received).toEqual(["second"]);
      if (delivery === "unknown") {
        expect(reply.code).toBe(1);
        expect(reply.err).toContain("delivery is unknown");
        expect(JSON.parse(reply.out).promptDelivered).toBeNull();
        expect(await readdir(join(state, "sessions"))).toHaveLength(1);
      } else {
        expect(reply.code, reply.err).toBe(0);
        const receipt = JSON.parse(reply.out);
        expect(receipt).toMatchObject({
          resumedFromSessionId: sessionId,
          status: "registered",
        });
        const waited = await start([
          "sessions",
          "wait",
          receipt.sessionId,
          "--include-response",
          "--timeout-ms",
          "5000",
        ]).result;
        expect(waited.code, waited.err).toBe(0);
        expect(JSON.parse(waited.out).sessions).toMatchObject([
          { id: receipt.sessionId, status: "completed", response: "second" },
        ]);
      }
    } finally {
      await channel.close();
    }
  },
);

test("queued native follow-up blocks a second resume and keeps following wait pending", async () => {
  const source = await dispatch();
  await writeFile(
    join(state, "config.json"),
    JSON.stringify({ maxSessions: 1 }),
  );
  const slot = join(state, "slots/local/global");
  await mkdir(slot, { recursive: true });
  await writeFile(
    join(slot, "0"),
    JSON.stringify({
      sessionId: source.sessionId,
      owner: {},
      adapter: "starting",
    }),
  );
  const result = await start([
    "dispatch",
    "--session",
    source.sessionId,
    "--prompt",
    "again",
    "--detach",
  ]).result;
  expect(result.code, result.err).toBe(0);
  const receipt = JSON.parse(result.out);
  expect(receipt.queue.position).toBe(1);
  try {
    expect(
      (
        await start([
          "sessions",
          "resume",
          source.sessionId,
          "--prompt",
          "duplicate",
        ]).result
      ).code,
    ).toBe(1);
    expect(
      (
        await start([
          "sessions",
          "wait",
          source.sessionId,
          "--timeout-ms",
          "100",
        ]).result
      ).code,
    ).toBe(1);
  } finally {
    expect(
      (await start(["sessions", "stop", receipt.sessionId]).result).code,
    ).toBe(0);
    await start(["sessions", "wait", receipt.sessionId]).result;
  }
});

test("dispatch defaults apply in the adapter and resume reuses the recorded request", async () => {
  await configure("selection-modes");
  await mkdir(state, { recursive: true });
  const file = join(state, "config.json");
  const defaults = {
    permissionMode: "caller",
    allow: ["read"],
    output: "json",
    targets: { claude: { model: "latest", mode: "act", allow: ["edit"] } },
  };
  await writeFile(file, JSON.stringify({ defaults }));
  const source = await json([
    "dispatch",
    "claude",
    "--allow",
    "read",
    "--allow",
    "search",
    "--prompt",
    "first",
  ]);
  expect(source.dispatchDefaults.values).toMatchObject({
    permissionMode: "caller",
    allow: ["read", "edit", "search"],
    model: "latest",
  });
  expect(JSON.parse(await record(source.sessionId)).session).toMatchObject({
    permissionMode: "caller",
    allowances: ["read", "edit", "search"],
    sessionMode: { requested: "act", applied: "act" },
  });
  expect(source.selection.requested.model).toBe("fixture/default");
  expect(source.sessionMode).toEqual({ requested: "act", applied: "act" });
  await writeFile(
    file,
    JSON.stringify({
      defaults: {
        output: "json",
        permissionMode: "deny",
        targets: { claude: { mode: "other", output: "text" } },
      },
    }),
  );
  await configure("selection");
  const next = await json([
    "sessions",
    "resume",
    source.sessionId,
    "--prompt",
    "again",
  ]);
  expect(next.exitCode).toBe(0);
  expect(next.sessionMode).toEqual({ requested: "act", applied: null });
  expect(next.warnings[0]).toContain("act");
  expect(next.dispatchDefaults.values).toMatchObject({
    permissionMode: "caller",
    allow: ["read", "edit", "search"],
    model: "fixture/default",
    output: "json",
  });
  const rejected = await start([
    "dispatch",
    "--session",
    next.sessionId,
    "--mode",
    "other",
    "--prompt",
    "again",
  ]).result;
  expect(rejected.code).toBe(1);
  expect(rejected.err).toContain("--mode");
});

test("latest accepts a legacy alias and fails without a current model", async () => {
  await configure("legacy-current");
  expect((await dispatch("--model", "latest")).selection.requested.model).toBe(
    "opus",
  );
  await configure();
  expect((await dispatch("--model", "latest")).error).toContain(
    "current model",
  );
});
test("unadvertised mode records the confirmed fallback and conflicts with accept-edits", async () => {
  await configure("selection-modes");
  const result = await dispatch("--session-mode", "unknown");
  expect(result.sessionMode).toEqual({ requested: "unknown", applied: "plan" });
  expect(result.warnings[0]).toContain("unknown");
  const rejected = await start([
    "dispatch",
    "claude",
    "--mode",
    "act",
    "--accept-edits",
  ]).result;
  expect(rejected.err).toContain("cannot be combined");
});

test("--session-mode requests a session mode and --mode still works with a warning", async () => {
  await configure("selection-modes");
  const chosen = await dispatchWithStderr("--session-mode", "act");
  expect(chosen.result.sessionMode).toEqual({
    requested: "act",
    applied: "act",
  });
  expect(chosen.err).not.toContain("deprecated");
  const legacy = await dispatchWithStderr("--mode", "act");
  expect(legacy.result.sessionMode).toEqual({
    requested: "act",
    applied: "act",
  });
  expect(legacy.err).toContain(
    "--mode is deprecated. Use --session-mode; --mode stops working in a later release.",
  );
  const agreeing = await dispatchWithStderr(
    "--mode",
    "act",
    "--session-mode",
    "act",
  );
  expect(agreeing.result.sessionMode.requested).toBe("act");
});

test("--mode and --session-mode with different values fail", async () => {
  const rejected = await start([
    "dispatch",
    "claude",
    "--cwd",
    workspace,
    "--mode",
    "act",
    "--session-mode",
    "plan",
    "--prompt",
    "first",
  ]).result;
  expect(rejected.code).toBe(1);
  expect(rejected.err).toContain(
    "--mode and --session-mode must name the same session mode. Use --session-mode.",
  );
});

test("a follow-up with the deprecated --mode warns and reports the new name", async () => {
  const source = await dispatch();
  const rejected = await start([
    "dispatch",
    "--session",
    source.sessionId,
    "--mode",
    "act",
    "--prompt",
    "again",
  ]).result;
  expect(rejected.code).toBe(1);
  expect(rejected.err).toContain("--mode is deprecated");
  expect(rejected.err).toContain(
    "--cwd, --model, --effort and --session-mode apply only to a new conversation.",
  );
});

async function registerModePeer(target: string, initialMode: string) {
  const dir = join(state, "adapters", target);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "active.json"),
    JSON.stringify({
      command: process.execPath,
      args: [peer, "mode-from-file", target],
      version: "1.0.0",
      env: { INITIAL_AGENT_MODE: initialMode },
    }),
  );
}

test.each([
  [
    "claude-acp",
    "auto",
    "acceptEdits",
    "default",
    "native-edit-modes",
    "session/set_mode",
  ],
  [
    "codex-acp",
    "agent",
    "workspace-write",
    "read-only",
    "selection-edit-modes",
    "session/set_config_option",
  ],
])(
  "%s explicitly switches before fresh, resumed and correction prompts",
  async (target, initial, on, off, scenario, setter) => {
    await registerModePeer(target, initial);
    await writeFile(join(workspace, ".acpxrc.json"), "{}");
    await configure(scenario);
    await writeFile(
      join(state, "config.json"),
      JSON.stringify({
        defaults: {
          allow: ["read"],
          targets: { [target]: { allow: ["edit"], mode: initial } },
        },
      }),
    );
    const first = await json([
      "dispatch",
      target,
      "--alias",
      "editing",
      "--accept-edits",
      "--no-allow",
      "--output",
      "json",
      "--prompt",
      "first",
    ]);
    expect(first.sessionMode).toEqual({ requested: on, applied: on });
    expect(first.dispatchDefaults.sources.allow).toEqual(["cli"]);
    expect(first.dispatchDefaults.values.allow).toEqual([]);
    const next = await json([
      "dispatch",
      "--alias",
      "editing",
      "--no-accept-edits",
      "--allow",
      "search",
      "--output",
      "json",
      "--prompt",
      "second",
    ]);
    expect(next.sessionMode).toEqual({ requested: off, applied: off });
    expect(next.dispatchDefaults.values.allow).toEqual(["search"]);
    const correction = await json(
      resume(next.sessionId, "--no-allow", "--prompt", "correct"),
    );
    expect(correction.sessionMode).toEqual({ requested: off, applied: off });
    expect(
      JSON.parse(await record(correction.sessionId)).session,
    ).toMatchObject({
      acceptEdits: false,
      allowances: [],
      dispatchDefaults: { sources: { mode: "cli", allow: ["cli"] } },
    });
    const calls = (await trace()).filter((e) =>
      [setter, "session/prompt"].includes(e.method),
    );
    expect(calls.map((e) => e.method)).toEqual([
      setter,
      "session/prompt",
      setter,
      "session/prompt",
      setter,
      "session/prompt",
    ]);
    expect(
      calls
        .filter((e) => e.method === setter)
        .map((e) => e.params.modeId ?? [e.params.configId, e.params.value]),
    ).toEqual(
      target === "claude-acp"
        ? [on, off, off]
        : [
            ["mode", on],
            ["mode", off],
            ["mode", off],
          ],
    );
    await configure(`${scenario}-unsafe`);
    const refused = await json([
      "dispatch",
      "--session",
      correction.sessionId,
      "--no-accept-edits",
      "--no-allow",
      "--output",
      "json",
      "--prompt",
      "again",
    ]);
    expect(refused.failure.code).toBe("mode_unavailable");
    expect(refused.sessionMode).toEqual({ requested: off, applied: initial });
    expect(
      (await trace()).filter((e) => e.method === "session/prompt"),
    ).toHaveLength(3);
  },
);

test("installed-only resume uses the recorded Codex install for edit mode and clears inherited allowances", async () => {
  await registerModePeer("codex-acp", "agent");
  await configure("selection-edit-modes");
  const source = await json([
    "dispatch",
    "codex",
    "--installed-only",
    "--accept-edits",
    "--allow",
    "edit",
    "--output",
    "json",
    "--prompt",
    "first",
  ]);
  expect(source.sessionMode.applied).toBe("workspace-write");
  expect(source.dispatchDefaults.values.allow).toEqual(["edit"]);

  // A fresh dispatch would now select the configured command.
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv: ["missing-custom-command"] } },
    }),
  );
  const next = await json(
    resume(
      source.sessionId,
      "--installed-only",
      "--no-accept-edits",
      "--no-allow",
      "--prompt",
      "second",
    ),
  );
  expect(next.status).toBe("completed");
  expect(next.sessionMode).toEqual({
    requested: "read-only",
    applied: "read-only",
  });
  expect(next.dispatchDefaults.values.allow).toEqual([]);
  expect(JSON.parse(await record(next.sessionId)).session.launcher.source).toBe(
    "registry-install",
  );
});

test("Codex requires the mode config option and its returned confirmation on continue", async () => {
  await registerModePeer("codex-acp", "read-only");
  await configure("native-edit-modes");
  const failed = await json([
    "dispatch",
    "codex",
    "--no-accept-edits",
    "--output",
    "json",
    "--prompt",
    "first",
  ]);
  expect(failed.failure.code).toBe("mode_unavailable");
  await configure("selection-bare-mode");
  const bare = await json(
    continueRun(failed.sessionId, "--no-accept-edits", "--prompt", "retry"),
  );
  expect(bare.failure.code).toBe("mode_unconfirmed");
  expect((await trace()).map((e) => e.method)).not.toContain("session/prompt");
  expect((await trace()).map((e) => e.method)).not.toContain(
    "session/set_mode",
  );
  await configure("selection-edit-modes");
  const corrected = await json(
    continueRun(
      bare.sessionId,
      "--accept-edits",
      "--no-allow",
      "--prompt",
      "correct",
    ),
  );
  expect(corrected.sessionMode).toEqual({
    requested: "workspace-write",
    applied: "workspace-write",
  });
  expect(corrected.dispatchDefaults.sources.allow).toEqual(["cli"]);
});

test("resume uses the recorded custom launcher after a trusted install becomes available", async () => {
  await configure("native-edit-modes");
  const source = await dispatch("--accept-edits");
  expect(source.sessionMode.applied).toBe("acceptEdits");
  await registerModePeer("claude-acp", "auto");
  await writeFile(join(workspace, ".acpxrc.json"), "{}");
  const denied = await json(
    resume(source.sessionId, "--no-accept-edits", "--prompt", "again"),
  );
  expect(denied.failure.code).toBe("mode_unavailable");
  expect(
    (await trace()).filter((e) => e.method === "session/prompt"),
  ).toHaveLength(1);
});

test.each([
  { flags: ["--accept-edits", "--no-accept-edits"] },
  { flags: ["--mode", "plan", "--no-accept-edits"] },
  { flags: ["--no-allow", "--allow", "read"] },
])("dispatch rejects conflicting flags $flags", async ({ flags }) => {
  const run = await start(["dispatch", "claude", ...flags, "--prompt", "first"])
    .result;
  expect(run.code).toBe(1);
  expect(run.err).toContain("cannot be combined");
});

test("only canonical installed adapters qualify for automatic mode mapping", () => {
  for (const id of ["codex-acp", "claude-acp"]) {
    for (const source of [
      "path",
      "user-config",
      "worktree-override",
      "pinned-npx",
      "npx",
      "uvx",
      undefined,
    ] as const)
      expect(mappedAdapter(id, source)).toBeUndefined();
    expect(mappedAdapter(id, "managed")).toBe(id);
    expect(mappedAdapter(id, "registry-install")).toBe(id);
  }
  for (const alias of ["codex", "claude", "custom", undefined])
    expect(mappedAdapter(alias, "managed")).toBeUndefined();
});

test("normalizing a legacy target ID cannot confer edit-mode mapping on a later resume", async () => {
  await registerModePeer("codex-acp", "agent");
  await configure("selection-edit-modes");
  const source = await json([
    "dispatch",
    "codex",
    "--output",
    "json",
    "--prompt",
    "first",
  ]);
  const path = join(state, "sessions", `${source.sessionId}.json`);
  const stored = JSON.parse(await record(source.sessionId));
  delete stored.session.targetId;
  await writeFile(path, JSON.stringify(stored));
  const migrated = await json(resume(source.sessionId, "--prompt", "second"));
  expect(JSON.parse(await record(migrated.sessionId)).session.targetId).toBe(
    "codex-acp",
  );
  const refused = await json(
    resume(migrated.sessionId, "--no-accept-edits", "--prompt", "again"),
  );
  expect(refused.failure.code).toBe("mode_unavailable");
});

test.each(["load", "prompt"])(
  "Codex follow-up separates the %s model warning from the answer",
  async (phase) => {
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [process.execPath, peer, "mode-from-file"] } },
      }),
    );
    await configure("selection");
    const source = await json([
      "dispatch",
      "codex",
      "--output",
      "json",
      "--prompt",
      "first",
      ...selectionFlags,
    ]);
    expect(source.selection.confirmed).toEqual(savedSelection);
    await configure(`selection-${phase}-warning`);
    const answer =
      "Warning: This session was recorded with model X. Keep this answer.";
    const follow = await json([
      "dispatch",
      "--session",
      source.sessionId,
      "--output",
      "json",
      "--prompt",
      answer,
    ]);
    expect(follow.status).toBe("completed");
    expect(follow.text).toBe(answer);
    expect(follow.finalResponse).toBe(answer);
    expect(follow.selection.confirmed).toEqual(savedSelection);
    expect(follow.warnings).toEqual([
      expect.stringContaining("as it may affect Codex performance"),
    ]);
    expect(await journal(follow.sessionId)).not.toContain(
      "as it may affect Codex performance",
    );
  },
);

const httpServer = {
  type: "http",
  name: "assistant",
  url: "http://localhost:8787/mcp",
  headers: [{ name: "Authorization", value: "Bearer synthetic-private" }],
};
const stdioServer = {
  name: "tool",
  command: node,
  args: ["server.js"],
  env: [],
};

test("external MCP servers persist privately through new, load and resume", async () => {
  await configure("mcp");
  const source = await dispatch(
    "--mcp-server",
    JSON.stringify(httpServer),
    "--mcp-server",
    JSON.stringify(stdioServer),
  );
  expect(source.status).toBe("completed");
  const second = await json(resume(source.sessionId, "--prompt", "second"));
  expect(second.status).toBe("completed");
  await configure("mcp-resume");
  const third = await json([
    "dispatch",
    "--session",
    second.sessionId,
    "--prompt",
    "third",
    "--output",
    "json",
  ]);
  expect(third.status).toBe("completed");
  const opens = (await trace()).filter((e) => e.params?.mcpServers);
  expect(opens.map((e) => e.method)).toEqual([
    "session/new",
    "session/load",
    "session/resume",
  ]);
  for (const e of opens)
    expect(e.params.mcpServers).toEqual([httpServer, stdioServer]);
  for (const result of [source, second, third]) {
    expect(JSON.stringify(result)).not.toContain("synthetic-private");
    expect(await journal(result.sessionId)).not.toContain("synthetic-private");
    expect(
      JSON.parse(await record(result.sessionId)).session,
    ).not.toHaveProperty("mcpServers");
  }
  for (const args of [
    ["list", "--all"],
    ["watch", "--once", "--status", "finished", "--id", third.sessionId],
  ]) {
    const read = await start(["sessions", ...args, "--output", "json"]).result;
    expect(read.code, read.err).toBe(0);
    expect(read.out).toContain(third.sessionId);
    expect(read.out).not.toContain("synthetic-private");
  }
});

test("external MCP defaults and CLI overrides are independent of later config changes", async () => {
  await mkdir(state, { recursive: true });
  await writeFile(
    join(state, "config.json"),
    JSON.stringify({ mcpServers: [stdioServer] }),
  );
  const failed = await failedDispatch();
  await writeFile(
    join(state, "config.json"),
    JSON.stringify({ mcpServers: [httpServer] }),
  );
  const listed = await start(["config", "list", "--output", "json"]).result;
  expect(listed.code).toBe(0);
  expect(listed.out).not.toContain("synthetic-private");
  expect((await json(continueRun(failed.sessionId))).status).toBe("completed");
  expect(
    (await dispatch("--mcp-server", JSON.stringify(stdioServer))).status,
  ).toBe("completed");
  const opens = (await trace()).filter((e) => e.params?.mcpServers);
  expect(opens.map((e) => e.params.mcpServers)).toEqual([
    [stdioServer],
    [stdioServer],
    [stdioServer],
  ]);
});

test("external MCP unsupported transports and rejected parameters fail without exposing headers", async () => {
  const send = () =>
    dispatchWithStderr("--mcp-server", JSON.stringify(httpServer));
  const unsupported = await send();
  expect(unsupported.result.failure.code).toBe("mcp_transport_unsupported");
  await configure("mcp-reject");
  const rejected = await send();
  expect(rejected.result.failure.code).toBe("mcp_registration_failed");
  expect(JSON.stringify([unsupported, rejected])).not.toContain(
    "synthetic-private",
  );
  expect((await trace()).map((e) => e.method)).not.toContain("session/prompt");
});

test.each(["new", "load"])(
  "external MCP auth failure on session/%s clears cached auth without exposing credentials",
  async (method) => {
    await configure("mcp");
    const flags = ["--mcp-server", JSON.stringify(httpServer)];
    const source = await dispatch("--request-id", "original", ...flags);
    expect(source.status).toBe("completed");
    const cache = async () =>
      JSON.parse(await readFile(join(state, "auth", "claude.json"), "utf8"));
    expect((await cache()).authenticated).toBe(true);

    await configure("mcp-auth");
    const args =
      method === "load"
        ? resume("--request-id", "original", "--prompt", "second")
        : [
            "dispatch",
            "claude",
            "--prompt",
            "second",
            "--output",
            "json",
            ...flags,
          ];
    const { code, out, err } = await start(args, "", {
      TAUBE_DEBUG: method === "load" ? "1" : undefined,
    }).result;
    expect(code).toBe(1);
    const result = JSON.parse(out);
    expect(result).toMatchObject({
      status: "failed",
      failure: { code: "auth_required", acpErrorCode: -32000 },
      promptDelivered: false,
    });
    expect(await cache()).toMatchObject({
      authenticated: false,
      state: "unauthenticated",
      method: "dispatch",
    });
    const calls = (await trace()).filter(
      (e) => e.dispatcher === result.sessionId,
    );
    expect(calls.map((e) => e.method)).toEqual([
      "initialize",
      `session/${method}`,
    ]);
    const { session } = JSON.parse(await record(result.sessionId));
    expect(
      out + err + JSON.stringify(session) + (await journal(result.sessionId)),
    ).not.toContain("synthetic-private");
  },
);

test("external MCP servers stay registered when the adapter rejects optional caller tools", async () => {
  await configure("mcp-with-caller");
  const result = await json(
    [
      "dispatch",
      "claude",
      "--mcp-server",
      JSON.stringify(httpServer),
      "--output",
      "json",
      "--prompt",
      "test",
    ],
    "",
    { TAUBE_TEST_CALLER_TOOLS: "1" },
  );
  expect(result.status).toBe("completed");
  const opens = (await trace()).filter((e) => e.method === "session/new");
  expect(
    opens.map((e) => e.params.mcpServers.map((s: { name: string }) => s.name)),
  ).toEqual([["assistant", "taube-caller"], ["assistant"]]);
});

test("external MCP grants participate in detached replay and stay out of receipts", async () => {
  await configure("mcp");
  const send = (name: string) =>
    start([
      "dispatch",
      "claude",
      "--detach",
      "--request-id",
      "retry",
      "--output",
      "json",
      "--prompt",
      "test",
      "--mcp-server",
      JSON.stringify({ ...httpServer, name }),
    ]).result;
  const first = await send("original");
  expect(first.code, first.err).toBe(0);
  expect(first.out).not.toContain("synthetic-private");
  const id = JSON.parse(first.out).sessionId;
  expect((await start(["sessions", "wait", id]).result).code).toBe(0);
  expect(JSON.parse((await send("original")).out).sessionId).toBe(id);
  expect((await send("different")).code).toBe(1);
  expect(
    (await trace()).filter((e) => e.method === "session/new"),
  ).toHaveLength(1);
});
