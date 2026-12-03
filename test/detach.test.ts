import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { noCaller } from "./fixtures/caller-env.ts";

const root = resolve(import.meta.dir, "..");
const cli = join(root, "src/cli.ts");
const peer = join(root, "fixtures/agent.ts");
const heldPeer = join(import.meta.dir, "fixtures/turn-journal-peer.ts");
const dispatch = ["dispatch", "codex", "--detach", "--cwd", "project dir"];
let home: string;
let project: string;
let bin: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "taube-detach-")));
  project = join(home, "project dir");
  bin = join(home, "taube");
  await mkdir(project);
  await symlink(cli, bin);
});

afterEach(() => rm(home, { recursive: true, force: true }));

async function adapter(fixture: string) {
  await writeFile(
    join(project, ".acpxrc.json"),
    JSON.stringify({
      agents: { codex: { argv: [process.execPath, fixture, "codex"] } },
    }),
  );
}

// The inner cat drains stderr. The outer cat drains stdout. Both need EOF
// before the pipeline exits, including when a grandchild inherits either fd.
const pipeCli = '{ cat | "$@" 2>&1 >&3 | cat >&2; } 3>&1 | cat';

async function run(
  args: string[],
  input = "",
  { pipeline = pipeCli, cwd = home, env = {} } = {},
) {
  const files = await mkdtemp(join(home, "pipes-"));
  const stdin = Bun.file(join(files, "stdin"));
  const stdout = Bun.file(join(files, "stdout"));
  const stderr = Bun.file(join(files, "stderr"));
  await Bun.write(stdin, input);
  const child = Bun.spawn(
    ["bash", "-o", "pipefail", "-c", pipeline, "test", bin, ...args],
    {
      cwd,
      env: {
        ...process.env,
        ...noCaller,
        CLAUDE_CODE_SESSION_ID: "launch-conversation",
        HOME: home,
        LOSOFT_TAUBE_HOME: home,
        TAUBE_DISPATCHER: "caller",
        ...env,
      },
      stdin,
      stdout,
      stderr,
      timeout: 8000,
    },
  );
  const code = await child.exited;
  return { code, out: await stdout.text(), err: await stderr.text() };
}

async function json(args: string[]) {
  const result = await run(args);
  expect(result.code, result.err).toBe(0);
  return JSON.parse(result.out);
}

test.each(["foreground", "detached"])(
  "%s dispatch records the caller's git root separately from the adapter cwd",
  async (mode) => {
    const dispatcherProject = join(home, "source repo");
    const dispatcherCwd = join(dispatcherProject, "subdirectory");
    await mkdir(dispatcherCwd, { recursive: true });
    for (const cwd of [dispatcherProject, project]) {
      const { exitCode, stderr } = Bun.spawnSync(["git", "init", "--quiet"], {
        cwd,
      });
      expect(exitCode, stderr.toString()).toBe(0);
    }
    await adapter(peer);

    const scope = ["--dispatcher", project];
    const dispatched = await run(
      [
        "dispatch",
        "codex",
        "--cwd",
        "../../project dir",
        ...(mode === "detached" ? ["--detach"] : []),
        ...scope,
        "--request-id",
        mode,
        "--prompt",
        "hello",
      ],
      "",
      { cwd: dispatcherCwd },
    );
    expect(dispatched.code, dispatched.err).toBe(0);

    const {
      sessions: [waited],
    } = await json([
      "sessions",
      "wait",
      "--request-id",
      mode,
      "--timeout-ms",
      "5000",
      "--include-response",
      ...scope,
    ]);
    const {
      sessions: [session],
    } = await json(["sessions", "list", ...scope]);
    expect(session).toMatchObject({
      caller: {
        host: "claude",
        conversationId: "launch-conversation",
        source: "detected",
      },
      cwd: project,
      dispatcherCwd,
      dispatcherProject,
      status: "completed",
    });
    expect(waited).toEqual({ ...session, response: expect.any(String) });
    expect(JSON.parse(waited.response).cwd).toBe(project);
    expect(
      await json(["sessions", "watch", "--id", session.id, "--once", ...scope]),
    ).toEqual({ type: "status", session });
  },
  15_000,
);

test("source CLI closes its pipes while the worker owns a held turn", async () => {
  await adapter(heldPeer);
  const preload = join(home, "worker-env.cjs");
  await writeFile(
    preload,
    `
    if (process.argv[2] === "_dispatch-worker") {
      process.env.CLAUDE_CODE_SESSION_ID = "worker-only";
      require("node:fs").writeFileSync("worker-started", JSON.stringify({
        caller: process.env.CLAUDE_CODE_SESSION_ID,
        taubeHome: process.env.LOSOFT_TAUBE_HOME,
        hasLegacyHome: Object.hasOwn(process.env, "LOSOFT_TABE_HOME"),
      }));
    }
  `,
  );
  const prompt = "  detached private prompt\r\n\n雪\n";
  const args = [...dispatch, "--request-id", "held"];
  const release = () => writeFile(join(project, "release"), "");
  // Bound failures even if a regressed worker keeps the parent's pipes open.
  const safetyRelease = setTimeout(release, 7000);
  try {
    const env = {
      NODE_OPTIONS: `--require "${preload}"`,
      LOSOFT_TAUBE_HOME: undefined,
      LOSOFT_TABE_HOME: ".",
    };
    const rejected = await run(args, prompt, { env: { ...env, ...noCaller } });
    expect(rejected.code).toBe(1);
    expect(rejected.out).toBe("");
    expect(rejected.err).toContain("taube: caller_required:");
    await expect(readFile(join(home, "worker-started"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const { code, err, out } = await run(args, prompt, { env });
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(await Bun.file(join(home, "worker-started")).json()).toEqual({
      caller: "worker-only",
      taubeHome: home,
      hasLegacyHome: false,
    });
    const receipt = JSON.parse(out);
    expect(receipt).toEqual({
      target: "codex",
      dispatcher: "caller",
      status: "registered",
      sessionId: expect.any(String),
      requestId: "held",
    });
    // See the first chunk through the public CLI while the adapter waits.
    const history = ["sessions", "turns", receipt.sessionId];
    let live = await json(history);
    const deadline = Date.now() + 4000;
    while (!live.turns[0]?.response && Date.now() < deadline) {
      await Bun.sleep(20);
      live = await json(history);
    }
    expect(live.turns).toMatchObject([
      { prompt, response: "α\r\n", status: "running" },
    ]);
    const [name] = await readdir(join(home, "sessions"));
    const { owner, session } = await Bun.file(
      join(home, "sessions", name),
    ).json();
    expect(session).toMatchObject({
      status: "running",
      caller: {
        host: "claude",
        conversationId: "launch-conversation",
        source: "detected",
      },
      id: receipt.sessionId,
      cwd: project,
      dispatcherCwd: home,
      dispatcherProject: home,
    });
    process.kill(owner.pid, 0);
    if (process.platform === "linux")
      expect(
        await readFile(`/proc/${owner.pid}/cmdline`, "utf8"),
      ).not.toContain(prompt);
    const duplicate = await run([...args, "--prompt", "duplicate"]);
    expect(duplicate.code).toBe(1);
    expect(duplicate.out).toBe("");
    expect(duplicate.err).toContain("already exists");
    expect(await readdir(join(home, "sessions"))).toEqual([name]);
    await release();
    const { sessions } = await json([
      "sessions",
      "wait",
      "--request-id",
      "held",
      "--timeout-ms",
      "5000",
    ]);
    expect(sessions).toMatchObject([
      {
        id: receipt.sessionId,
        caller: session.caller,
        status: "completed",
        exitCode: 0,
      },
    ]);
    const { turns } = await json(history);
    expect(turns).toMatchObject([
      { prompt, response: `α\r\n${prompt}`, status: "completed" },
    ]);
  } finally {
    clearTimeout(safetyRelease);
    await release();
  }
}, 15000);

test("installed single-file CLI resolves the prompt file against the invocation cwd", async () => {
  await adapter(peer);
  const install = join(home, "installed");
  const dist = join(install, "dist");
  await mkdir(dist, { recursive: true });
  const build = Bun.spawnSync([
    process.execPath,
    "build",
    cli,
    "--target=node",
    "--packages=external",
    "--outdir",
    dist,
  ]);
  expect(build.exitCode, build.stderr.toString()).toBe(0);
  expect(await readdir(dist)).toEqual(["cli.js"]);
  await copyFile(join(root, "package.json"), join(install, "package.json"));
  await symlink(
    join(root, "node_modules"),
    join(install, "node_modules"),
    "dir",
  );
  bin = join(home, "installed-taube");
  await symlink(join(dist, "cli.js"), bin);

  const prompt = "  file prompt 🌳\r\nsecond line\n";
  await writeFile(join(home, "instruction"), prompt);
  await writeFile(join(project, "instruction"), "wrong directory");
  const { out, code, err } = await run(
    [...dispatch, "--prompt-file", "instruction"],
    "ignored stdin",
  );
  expect(code, err).toBe(0);
  const { sessionId, requestId } = JSON.parse(out);
  expect(requestId).toBeNull();
  const { sessions } = await json([
    "sessions",
    "wait",
    sessionId,
    "--timeout-ms",
    "5000",
  ]);
  expect(sessions[0].status).toBe("completed");
  const { turns } = await json(["sessions", "turns", sessionId]);
  expect(turns).toHaveLength(1);
  expect(turns[0].prompt).toBe(prompt);
  expect(JSON.parse(turns[0].response)).toMatchObject({
    cwd: project,
    instruction: prompt,
    taubeHome: home,
    hasLegacyHome: false,
  });
});

test.each([
  { prompt: "  inline 🌳\nsecond line\n", status: "completed", exitCode: 0 },
  { prompt: "permission", status: "failed", exitCode: 1 },
])(
  "detached --prompt reports $status through wait and turns",
  async ({ prompt, status, exitCode }) => {
    await adapter(peer);
    const { sessionId } = await json([
      ...dispatch,
      "--output",
      "json",
      "--prompt",
      prompt,
    ]);
    const { sessions } = await json([
      "sessions",
      "wait",
      sessionId,
      "--timeout-ms",
      "5000",
    ]);
    expect(sessions[0]).toMatchObject({ status, exitCode });
    const { turns } = await json(["sessions", "turns", sessionId]);
    expect(turns).toMatchObject([{ prompt, status }]);
  },
);

test("invalid inputs and a journal setup failure produce no receipt", async () => {
  for (const flags of [
    ["--prompt", " \n"],
    ["--prompt-file", "missing"],
    ["--cwd", "missing", "--prompt", "test"],
    ["--output", "invalid"],
  ]) {
    const result = await run([...dispatch, ...flags]);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).not.toBe("");
  }
  expect((await json(["sessions"])).sessions).toEqual([]);
  await writeFile(join(home, "turns"), "");
  const result = await run([...dispatch, "--prompt", "never delivered"]);
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(result.err).toContain("turns");
  expect((await json(["sessions"])).sessions).toMatchObject([
    { status: "failed" },
  ]);
});

test("losing the receipt reader closes the handshake before adapter launch", async () => {
  await adapter(peer);
  const prompt = "private\ninline instruction";
  const { code, err } = await run(
    [...dispatch, "--request-id", "unread", "--prompt", prompt],
    "",
    { pipeline: '"$@" | true' },
  );
  expect(code).toBe(1);
  expect(err).toContain("EPIPE");
  expect(err).not.toContain(prompt);
  const {
    sessions: [session],
  } = await json([
    "sessions",
    "wait",
    "--request-id",
    "unread",
    "--timeout-ms",
    "5000",
  ]);
  expect(session).toMatchObject({ acpSessionId: null, status: "failed" });
  expect((await json(["sessions", "turns", session.id])).turns).toEqual([]);
});

test("detached stop leaves registration successful and wait reports exit 130", async () => {
  await adapter(heldPeer);
  const receipt = await json([...dispatch, "--prompt", "hold"]);
  expect(receipt.status).toBe("registered");
  try {
    expect(
      await json(["sessions", "stop", receipt.sessionId, "--mine"]),
    ).toEqual({
      sessionId: receipt.sessionId,
      status: "stopping",
    });
    const waited = await json([
      "sessions",
      "wait",
      receipt.sessionId,
      "--timeout-ms",
      "5000",
    ]);
    expect(waited.sessions).toMatchObject([
      { id: receipt.sessionId, status: "interrupted", exitCode: 130 },
    ]);
  } finally {
    await writeFile(join(project, "release"), "");
  }
}, 15_000);

test.each(["allow_once", "deny", "cancel", "abort"])(
  "caller permission %s on a registered synthetic dispatch",
  async (decision) => {
    await adapter(peer);
    const { sessionId } = await json([
      ...dispatch,
      "--permission-mode",
      "caller",
      "--prompt",
      "caller permission",
    ]);
    const list = ["sessions", "permissions", sessionId];
    let requests = (await json(list)).requests;
    const deadline = Date.now() + 4000;
    while (!requests.length && Date.now() < deadline) {
      await Bun.sleep(20);
      requests = (await json(list)).requests;
    }
    expect(requests).toEqual([
      {
        requestId: expect.any(String),
        toolKind: "edit",
        toolTitle: "Write file",
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      },
    ]);
    const resolve = [
      "sessions",
      "permission",
      sessionId,
      requests[0].requestId,
    ];
    const allow = [...resolve, "--option", "allow_once"];
    if (decision === "allow_once") {
      for (const env of [
        { CLAUDE_CODE_SESSION_ID: "other" },
        {
          CLAUDE_CODE_SESSION_ID: undefined,
          CODEX_THREAD_ID: "launch-conversation",
        },
        { TAUBE_DISPATCHER: "other" },
      ]) {
        for (const args of [list, allow])
          expect((await run(args, "", { env })).code).toBe(1);
      }
      for (const args of [
        [...resolve, "--option", "allow_always"],
        [...allow, "--cancel"],
        [...allow, "--all"],
      ])
        expect((await run(args)).code).toBe(1);
      const competing = await Promise.all([run(allow), run(allow)]);
      expect(competing.map((r) => r.code).sort()).toEqual([0, 1]);
    } else if (decision === "abort") {
      const [name] = await readdir(join(home, "sessions"));
      const { owner } = await Bun.file(join(home, "sessions", name)).json();
      process.kill(owner.pid, "SIGTERM");
    } else {
      expect(
        await json([
          ...resolve,
          ...(decision === "cancel" ? ["--cancel"] : ["--option", decision]),
        ]),
      ).toEqual({ accepted: true });
    }
    const waited = await run([
      "sessions",
      "wait",
      sessionId,
      "--timeout-ms",
      "5000",
      "--include-response",
    ]);
    const [session] = JSON.parse(waited.out).sessions;
    if (decision === "abort") expect(session.status).toBe("interrupted");
    else if (decision === "cancel") {
      expect(session.failure.code).toBe("permission_required");
      expect(JSON.parse(session.response)).toEqual({ outcome: "cancelled" });
    } else {
      expect(session.status).toBe("completed");
      expect(JSON.parse(session.response)).toEqual({
        outcome: "selected",
        optionId: decision,
      });
    }
    expect((await run(allow)).code).toBe(1);
    expect(await readdir(join(home, "permissions"))).toEqual([]);
  },
  20_000,
);
