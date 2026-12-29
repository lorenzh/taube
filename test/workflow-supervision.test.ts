// Exercise detached supervision through the public CLI and a fixed local ACP peer.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { noCaller } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const node = Bun.which("node") as string;
const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/workflow-peer.ts");
const dispatcher = "codex:fixture-caller";
let dir: string;
const runs = new Set<string>();
const children = new Set<ReturnType<typeof command>["child"]>();

type Request = {
  sessionId: string;
  requestId: string;
  step: string;
  expiresAt: string;
};

function command(
  args: string[],
  caller: Record<string, string | undefined> = {},
) {
  const started = performance.now();
  const child = Bun.spawn([node, cli, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      ...noCaller,
      HOME: dir,
      LOSOFT_TAUBE_HOME: dir,
      TAUBE_WORKFLOW_DEPTH: undefined,
      CODEX_THREAD_ID: "fixture-caller",
      TAUBE_DISPATCHER: dispatcher,
      ...caller,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.add(child);
  const result = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([out, err, code]) => {
    children.delete(child);
    return {
      code,
      err,
      doc: out ? JSON.parse(out) : undefined,
      elapsed: performance.now() - started,
    };
  });
  return { child, result };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "workflow-supervision-"));
  const adapter = join(dir, "adapters", "claude-acp");
  await mkdir(adapter, { recursive: true });
  await writeFile(
    join(adapter, "active.json"),
    JSON.stringify({
      manifest: {
        id: "claude-acp",
        name: "Claude",
        version: "1.0.0",
        description: "local supervision fixture",
        distribution: {
          npx: { package: "@agentclientprotocol/claude-agent-acp@1.0.0" },
        },
      },
      installation: {
        version: "1.0.0",
        command: node,
        args: [peer, dir],
        env: {},
      },
    }),
  );
});

afterEach(async () => {
  await Promise.all(
    [...runs].map(async (run) => {
      await command(["workflow", "stop", run]).result;
      await command(["workflow", "wait", run]).result;
    }),
  );
  for (const child of children) child.kill();
  await Promise.all([...children].map((child) => child.exited));
  runs.clear();
  await rm(dir, { recursive: true, force: true });
});

async function launch(name: string, prompt: string) {
  const file = join(dir, `${name}.json`);
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      limits: { runTimeout: 45 },
      steps: { check: { agent: "claude", prompt, schema: { type: "object" } } },
      output: "$check",
    }),
  );
  const { code, err, doc } = await command([
    "workflow",
    "run",
    file,
    "--cwd",
    dir,
    "--detach",
    "--permission-mode",
    "caller",
  ]).result;
  expect(code, err).toBe(0);
  const id = doc.runId as string;
  runs.add(id);
  expect(doc).toEqual({
    runId: id,
    status: "running",
    journal: join(dir, "workflows", id),
  });
  return id;
}

function listen(run: string) {
  return command(["workflow", "permissions", run, "--wait"]);
}

function observe(run: string, startPermission = listen) {
  const completion = command(["workflow", "wait", run]).result;
  let permission = startPermission(run);
  let count = 1;
  let finished = false;
  const terminal = completion.then(async (result) => {
    finished = true;
    if (permission.child.exitCode === null) permission.child.kill();
    await permission.result;
    return result;
  });
  return {
    terminal,
    get permission() {
      return permission.result;
    },
    get invocations() {
      return count;
    },
    rearm() {
      if (finished) throw Error("Run has completed");
      if (permission.child.exitCode === null)
        throw Error("Permission wait is still active");
      permission = startPermission(run);
      count++;
    },
  };
}

function answer(run: string, request: Request, ...args: string[]) {
  return [
    "sessions",
    "permission",
    request.sessionId,
    request.requestId,
    "--dispatcher",
    run,
    ...args,
  ];
}

async function verifiedRequest(
  run: string,
  result: Awaited<ReturnType<typeof listen>["result"]>,
) {
  expect(result.code, result.err).toBe(0);
  expect(result.doc.requests).toHaveLength(1);
  const [request] = result.doc.requests as Request[];
  expect(typeof request.sessionId).toBe("string");
  expect(typeof request.requestId).toBe("string");
  expect(request).toMatchObject({
    step: "check",
    toolTitle: "Edit fixture",
    toolKind: "edit",
    description: `Edit fixture (edit)\nPaths: ${join(dir, "example.txt")}`,
    options: [
      { optionId: "edit", kind: "allow_once" },
      { optionId: "reject", kind: "reject_once" },
    ],
  });
  expect(Date.parse(request.expiresAt)).toBeGreaterThan(Date.now());
  const details = await command([
    "sessions",
    "permissions",
    request.sessionId,
    "--include-action",
    "--dispatcher",
    run,
  ]).result;
  expect(details.code, details.err).toBe(0);
  expect(details.doc.requests).toEqual([
    expect.objectContaining({
      requestId: request.requestId,
      action: { paths: [join(dir, "example.txt")] },
    }),
  ]);
  return request;
}

async function rejectOtherCallers(run: string, request: Request) {
  const listing = ["workflow", "permissions", run, "--wait"];
  const approval = answer(run, request, "--option", "edit");
  for (const identity of [
    { CODEX_THREAD_ID: "other-conversation" },
    { CODEX_THREAD_ID: undefined, GROK_SESSION_ID: "fixture-caller" },
  ]) {
    const [list, respond] = await Promise.all([
      command([...listing, "--dispatcher", run], identity).result,
      command(approval, identity).result,
    ]);
    expect(list.code).not.toBe(0);
    expect(list.doc.problems[0].message).toContain(
      "initiating caller and dispatcher",
    );
    expect(respond.code).not.toBe(0);
    expect(respond.err).toContain("No live permission channel");
  }
  expect(
    (await command(listing, { TAUBE_DISPATCHER: "other" }).result).code,
  ).not.toBe(0);
}

test("collects concurrent workflows and delivers the precise decision while approval is pending", async () => {
  const [a, b] = await Promise.all([
    launch("a", "supervision permission").then((run) => ({
      run,
      observer: observe(run),
    })),
    launch("b", "supervision decision").then((run) => ({
      run,
      observer: observe(run),
    })),
  ]);
  expect(a.run).not.toBe(b.run);
  const request = await verifiedRequest(a.run, await a.observer.permission);
  await rejectOtherCallers(a.run, request);
  const released = performance.now();
  await writeFile(join(dir, "release-decision"), "");
  const first = await Promise.race([
    a.observer.terminal.then((result) => ({ run: a.run, result })),
    b.observer.terminal.then((result) => ({ run: b.run, result })),
  ]);
  expect(first.run).toBe(b.run);
  expect(performance.now() - released).toBeLessThan(scaled(7_500));
  expect(first.result.code, first.result.err).toBe(0);
  expect(first.result.doc).toMatchObject({
    status: "completed",
    output: {
      status: "needs_decision",
      decision: "Retain the parser change or the formatter change?",
    },
  });
  expect((await command(["workflow", "status", a.run]).result).doc.status).toBe(
    "running",
  );

  // Only the fixed synthetic edit can reach this response.
  expect(
    (await command(answer(a.run, request, "--option", "edit")).result).code,
  ).toBe(0);
  a.observer.rearm();
  await writeFile(join(dir, "release-ready"), "");
  const { doc, code, err } = await a.observer.terminal;
  expect(code, err).toBe(0);
  expect(doc).toMatchObject({
    status: "completed",
    output: { status: "ready", artifact: "checked.txt" },
  });
  expect(await readFile(join(dir, "checked.txt"), "utf8")).toBe(
    "configuration checked\n",
  );
  expect(await Bun.file(join(dir, "decisions")).json()).toEqual({
    outcome: { outcome: "selected", optionId: "edit" },
  });
  expect(a.observer.invocations).toBe(2);
  expect(b.observer.invocations).toBe(1);
  expect(children.size).toBe(0);

  const early = await listen(b.run).result;
  expect(early.code, early.err).toBe(0);
  expect(early.doc).toEqual({ requests: [] });
  expect(early.elapsed).toBeLessThan(scaled(5_000));
  expect((await command(["workflow", "status", b.run]).result).doc.status).toBe(
    "completed",
  );
  const late = await command(["workflow", "wait", b.run]).result;
  expect(late.code, late.err).toBe(0);
  expect(late.doc).toEqual(first.result.doc);
  expect(late.elapsed).toBeLessThan(scaled(5_000));
});

test("re-arms after the real bounded timeout and closes an outstanding waiter on completion", async () => {
  const run = await launch("idle", "supervision ready");
  const observer = observe(run);
  const idle = await observer.permission;
  expect(idle.code, idle.err).toBe(0);
  expect(idle.doc).toEqual({ requests: [] });
  expect(idle.elapsed).toBeGreaterThanOrEqual(14_500);
  expect(idle.elapsed).toBeLessThan(scaled(20_000));
  expect(observer.invocations).toBe(1);
  expect((await command(["workflow", "status", run]).result).doc.status).toBe(
    "running",
  );
  observer.rearm();
  const started = performance.now();
  await writeFile(join(dir, "release-ready"), "");
  expect((await observer.terminal).doc.status).toBe("completed");
  expect(performance.now() - started).toBeLessThan(scaled(5_000));
  expect(observer.invocations).toBe(2);
  expect(children.size).toBe(0);
});

test("reconciles repeated immediate empties without respawning while completion remains pending", async () => {
  const run = await launch("early-empty", "supervision ready");
  const preload = join(dir, "early-permission-timeout.mjs");
  // Fault injection affects only the permission CLI's timeout. The worker,
  // status queries and completion waiter run with their usual clocks.
  await writeFile(
    preload,
    `
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => timeout(ms === 15000 ? 1 : ms);
  `,
  );
  const observer = observe(run, (id) =>
    command(["workflow", "permissions", id, "--wait"], {
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    }),
  );
  const reconcile = async () => {
    const empty = await observer.permission;
    expect(empty.code, empty.err).toBe(0);
    expect(empty.doc).toEqual({ requests: [] });
    expect(empty.elapsed).toBeLessThan(scaled(5_000));
    const status = await command(["workflow", "status", run]).result;
    expect(status.code, status.err).toBe(0);
    expect(status.doc.status).toBe("running");
  };
  await reconcile();
  observer.rearm();
  await reconcile();
  expect(children.size).toBe(1);
  await writeFile(join(dir, "release-ready"), "");
  const terminal = await observer.terminal;
  expect(terminal.code, terminal.err).toBe(0);
  expect(terminal.doc).toMatchObject({
    status: "completed",
    output: { status: "ready", artifact: "checked.txt" },
  });
  expect(observer.invocations).toBe(2);
  expect(children.size).toBe(0);
});

test("cancels a verified request and collects the failure when an observer has disconnected", async () => {
  const run = await launch("cancel", "supervision permission");
  const disconnected = command(["workflow", "wait", run]);
  disconnected.child.kill();
  expect((await disconnected.result).code).not.toBe(0);

  const observer = observe(run);
  const request = await verifiedRequest(run, await observer.permission);
  const badWait = await command(["workflow", "wait", "wf-missing"]).result;
  expect(badWait.code).not.toBe(0);
  expect(badWait.doc.problems[0].message).toBeTruthy();
  expect((await command(answer(run, request, "--cancel")).result).code).toBe(0);
  observer.rearm();
  const failed = await observer.terminal;
  expect(failed.code).toBe(1);
  expect(failed.doc).toMatchObject({ status: "failed" });
  const journal = await command(["workflow", "journal", run]).result;
  expect(journal.doc.events).toContainEqual(
    expect.objectContaining({
      type: "dispatch_finished",
      data: expect.objectContaining({
        failure: expect.objectContaining({ code: "permission_required" }),
      }),
    }),
  );
  expect(await Bun.file(join(dir, "checked.txt")).exists()).toBe(false);
  expect(await Bun.file(join(dir, "decisions")).json()).toEqual({
    outcome: { outcome: "cancelled" },
  });
  expect(observer.invocations).toBe(2);
  expect(children.size).toBe(0);
});

test("collects a stopped workflow with a live request and rejects a late answer", async () => {
  const run = await launch("stop", "supervision permission");
  const observer = observe(run);
  const request = await verifiedRequest(run, await observer.permission);
  const stop = await command(["workflow", "stop", run]).result;
  expect(stop.code, stop.err).toBe(0);
  expect(stop.doc).toEqual({ stopping: true });

  const terminal = await observer.terminal;
  expect(terminal.code).toBe(130);
  expect(terminal.doc).toMatchObject({ status: "interrupted" });
  const late = await command(answer(run, request, "--cancel")).result;
  expect(late.code).not.toBe(0);
  expect((await listen(run).result).doc).toEqual({ requests: [] });
  expect(await Bun.file(join(dir, "checked.txt")).exists()).toBe(false);
  expect(children.size).toBe(0);
});
