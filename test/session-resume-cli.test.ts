import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type SessionRecord, sessionRecordName } from "../src/sessions.ts";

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
  return writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: { claude: { argv: [process.execPath, peer, mode] } },
    }),
  );
}
function start(args: string[], input = "") {
  const stdout = Bun.file(join(home, `stdout-${children.length}`));
  const stderr = Bun.file(join(home, `stderr-${children.length}`));
  const child = Bun.spawn([node, "--experimental-strip-types", cli, ...args], {
    cwd: args[0] === "dispatch" ? workspace : caller,
    env: {
      ...process.env,
      LOSOFT_TAUBE_HOME: state,
      GIT_CEILING_DIRECTORIES: home,
      TAUBE_DISPATCHER: "owner",
      NODE_NO_WARNINGS: "1",
    },
    stdin: new Blob([input]),
    stdout,
    stderr,
    timeout: 10000,
  });
  children.push(child);
  const result = child.exited.then(async (code) => ({
    code,
    out: await stdout.text(),
    err: await stderr.text(),
  }));
  return { child, result };
}
async function json(args: string[], input?: string) {
  const { code, out, err } = await start(args, input).result;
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
function resume(...args: string[]) {
  return ["sessions", "resume", "--output", "json", ...args];
}
async function trace() {
  const content = await readFile(join(workspace, "trace"), "utf8");
  return content
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
async function waitFor(method: string, lastDispatcher?: string) {
  const until = Date.now() + 5000;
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

test("resume loads in a fresh adapter, links the child and journals only its prompt", async () => {
  const requestId = "../a request";
  const source = await dispatch("--request-id", requestId);
  const path = join(
    state,
    "sessions",
    sessionRecordName({ id: source.sessionId, dispatcher: "owner", requestId }),
  );
  const before = await Promise.all([
    readFile(path, "utf8"),
    journal(source.sessionId),
  ]);
  const prompt = "  next\nturn 🌿\n";
  await writeFile(join(caller, "prompt.txt"), prompt);
  const call = resume("--request-id", requestId, "--prompt-file", "prompt.txt");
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
    params: { sessionId: source.acpSessionId, cwd: workspace, mcpServers: [] },
  });
  expect(events[4].pid).not.toEqual(events[1].pid);
  expect(events[5].params.sessionId).toBe(source.acpSessionId);
  const entries = (await journal(child.sessionId))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(entries).toMatchObject([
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
});

test.each(["unsupported", "missing"])(
  "%s load fails before prompting and allows retry",
  async (mode) => {
    const source = await dispatch();
    await configure(mode);
    const call = resume(source.sessionId, "--prompt", "second");
    const failed = await json(call);
    expect(failed).toMatchObject({
      status: "failed",
      text: "",
      resumedFromSessionId: source.sessionId,
    });
    expect(await journal(failed.sessionId)).toBe("");
    expect((await trace()).slice(3).map((e) => e.method)).toEqual(
      mode === "unsupported" ? ["initialize"] : ["initialize", "session/load"],
    );
    await configure();
    expect((await json(call)).status).toBe("completed");
  },
);

test("rejects foreign, missing, running and unattached sources before spawning", async () => {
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
});

test("native lock precedes spawn across source aliases and releases on a pre-prompt crash", async () => {
  const source = await dispatch();
  const alias = await dispatch("--dispatcher", "other");
  await configure("hold-load");
  const held = start(resume(source.sessionId, "--prompt", "hold"));
  await waitFor("session/load");
  const events = await trace();
  const call = resume(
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
}, 12000);

test("a crash after prompt delivery prevents retry from the previous checkpoint", async () => {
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
});
