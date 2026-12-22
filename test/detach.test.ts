import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ownerIsDead } from "../src/sessions.ts";
import { detectedCallerEnv, noCaller } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const root = resolve(import.meta.dir, "..");
const cli = join(root, "src/cli.ts");
const peer = join(root, "fixtures/agent.ts");
const heldPeer = join(import.meta.dir, "fixtures/turn-journal-peer.ts");
const foreground = ["dispatch", "codex", "--cwd", "project dir"];
const dispatch = [...foreground, "--detach"];

function replaceOption(args: string[], flag: string, value: string) {
  const index = args.indexOf(flag);
  if (index < 0) throw new Error(`Missing fixture option ${flag}`);
  return args.with(index + 1, value);
}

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

async function adapter(fixture: string, cwd = project, target = "codex") {
  await writeFile(
    join(cwd, ".acpxrc.json"),
    JSON.stringify({
      agents: { [target]: { argv: [process.execPath, fixture, target] } },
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
      timeout: scaled(20_000),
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
    expect(waited).toEqual({
      ...session,
      turnNumber: 1,
      response: expect.any(String),
    });
    expect(JSON.parse(waited.response).cwd).toBe(project);
    expect(
      await json(["sessions", "watch", "--id", session.id, "--once", ...scope]),
    ).toEqual({ type: "status", session });
  },
  scaled(15_000),
);

test(
  "source CLI closes its pipes while the worker owns a held turn",
  async () => {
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
    const args = [
      ...dispatch,
      "--request-id",
      "held",
      "--result-file",
      "answer",
    ];
    const release = () => writeFile(join(project, "release"), "");
    // Bound failures even if a regressed worker keeps the parent's pipes open.
    const safetyRelease = setTimeout(release, scaled(7000));
    try {
      const env = {
        NODE_OPTIONS: `--require "${preload}"`,
        LOSOFT_TAUBE_HOME: undefined,
        LOSOFT_TABE_HOME: ".",
      };
      const rejected = await run(args, prompt, {
        env: { ...env, ...noCaller },
      });
      expect(rejected.code).toBe(1);
      expect(rejected.out).toBe("");
      expect(rejected.err).toContain("taube: caller_required:");
      await expect(
        readFile(join(home, "worker-started")),
      ).rejects.toMatchObject({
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
        dispatchDefaults: expect.objectContaining({
          values: expect.objectContaining({ permissionMode: "deny" }),
          sources: expect.objectContaining({ permissionMode: "builtin" }),
        }),
        target: "codex",
        dispatcher: "caller",
        status: "registered",
        sessionId: expect.any(String),
        requestId: "held",
        resultFile: join(home, "answer"),
        resultFileSource: null,
      });
      expect(await Bun.file(receipt.resultFile).exists()).toBe(false);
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
      expect(JSON.parse(duplicate.out)).toMatchObject({
        sessionId: null,
        failure: { code: "request_id_conflict" },
      });
      expect(duplicate.out).not.toContain(prompt);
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
      expect(sessions[0]).toMatchObject({
        resultFile: receipt.resultFile,
        resultFileSource: "transcript",
      });
      expect(
        (await json(["sessions", "list", "--mine"])).sessions[0],
      ).toMatchObject({
        resultFile: receipt.resultFile,
        resultFileSource: "transcript",
      });
      expect(await Bun.file(receipt.resultFile).text()).toBe(`α\r\n${prompt}`);
      const { turns } = await json(history);
      expect(turns).toMatchObject([
        { prompt, response: `α\r\n${prompt}`, status: "completed" },
      ]);
    } finally {
      clearTimeout(safetyRelease);
      await release();
    }
  },
  scaled(15000),
);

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

test.each(["foreground", "detached"])(
  "%s dispatch preserves a thrown error in list, wait and watch",
  async (mode) => {
    await adapter(peer);
    const requestId = "bad-model";
    const launched = await run([
      ...(mode === "detached" ? dispatch : foreground),
      "--request-id",
      requestId,
      "--model",
      "unknown",
      "--prompt",
      "never delivered",
    ]);
    expect(launched.code).toBe(mode === "detached" ? 0 : 1);
    if (mode === "detached") expect(launched.err).toBe("");
    const wait = [
      "sessions",
      "wait",
      "--request-id",
      requestId,
      "--timeout-ms",
      "5000",
    ];
    const {
      sessions: [{ turnNumber, ...session }],
    } = await json(wait);
    expect(turnNumber).toBeNull();
    const error = 'The adapter does not advertise --model "unknown".';
    expect(session).toMatchObject({
      status: "failed",
      exitCode: 1,
      error: expect.stringContaining(error),
    });
    expect(await json([...wait, "--include-result"])).toEqual({
      sessions: [{ ...session, turnNumber, result: null }],
    });
    expect(await json(["sessions", "list"])).toEqual({ sessions: [session] });
    expect(
      await json(["sessions", "watch", "--id", session.id, "--once"]),
    ).toEqual({
      type: "status",
      session,
    });
  },
  scaled(45_000),
);

test(
  "a detached follow-up uses the model and effort reported by the first turn",
  async () => {
    await adapter(peer);
    const { sessionId } = await json([
      ...dispatch,
      "--request-id",
      "switch-model",
      "--model",
      "standard",
      "--effort",
      "low",
      "--prompt",
      "/model alternate",
    ]);
    const release = () => writeFile(join(project, "release"), "");
    try {
      const { messageId } = await json([
        "sessions",
        "send",
        "--request-id",
        "switch-model",
        "--prompt",
        "Reply OK",
      ]);
      await release();
      const { sessions } = await json([
        "sessions",
        "wait",
        sessionId,
        "--timeout-ms",
        "5000",
      ]);
      expect(sessions).toMatchObject([
        {
          status: "completed",
          exitCode: 0,
          selection: {
            requested: { model: "standard", effort: "low" },
            confirmed: { model: "alternate", effort: "high" },
          },
        },
      ]);
      const { turns, messages } = await json(["sessions", "turns", sessionId]);
      expect(turns).toMatchObject([
        { prompt: "/model alternate", status: "completed" },
        { prompt: "Reply OK", status: "completed" },
      ]);
      expect(messages).toEqual([
        {
          messageId,
          prompt: "Reply OK",
          promptDelivered: true,
          queuedAt: expect.any(String),
          status: "delivered",
          turnNumber: 2,
        },
      ]);
    } finally {
      await release();
    }
  },
  scaled(45_000),
);

test(
  "invalid inputs and a journal setup failure produce no receipt",
  async () => {
    await adapter(peer);
    for (const args of [
      [...dispatch, "--prompt", " \n"],
      [...dispatch, "--prompt-file", "missing"],
      [...replaceOption(dispatch, "--cwd", "missing"), "--prompt", "test"],
      [...dispatch, "--output", "invalid"],
    ]) {
      const result = await run(args);
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err).not.toBe("");
    }
    expect((await json(["sessions"])).sessions).toEqual([]);
    await writeFile(join(home, "turns"), "");
    const result = await run([...dispatch, "--prompt", "never delivered"], "", {
      env: { TAUBE_OFFLINE: "1" },
    });
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("turns");
    const { sessions } = await json(["sessions"]);
    expect(sessions).toMatchObject([{ status: "failed", exitCode: 1 }]);
    const { owner } = await Bun.file(
      join(home, "sessions", `${sessions[0].id}.json`),
    ).json();
    const deadline = Date.now() + scaled(5_000);
    while (!(await ownerIsDead(owner)) && Date.now() < deadline)
      await delay(25);
    expect(await ownerIsDead(owner)).toBe(true);
  },
  scaled(20_000),
);

test("a detached dispatch without a request ID still requires a receipt reader", async () => {
  await adapter(peer);
  const prompt = "private\ninline instruction";
  const { code, err } = await run([...dispatch, "--prompt", prompt], "", {
    pipeline: '"$@" | true',
  });
  expect(code).toBe(1);
  expect(err).toContain("EPIPE");
  expect(err).not.toContain(prompt);
  const {
    sessions: [session],
  } = await json([
    "sessions",
    "wait",
    (await json(["sessions", "list"])).sessions[0].id,
    "--timeout-ms",
    "5000",
  ]);
  expect(session).toMatchObject({ acpSessionId: null, status: "failed" });
  expect((await json(["sessions", "turns", session.id])).turns).toEqual([]);
});

test(
  "an explicit request ID survives a broken receipt pipe and concurrent CLI retries",
  async () => {
    const instrumented = join(home, "instrumented.ts");
    await writeFile(
      instrumented,
      `
    import { appendFileSync } from "node:fs";
    appendFileSync("starts", "start\\n");
    await import(${JSON.stringify(heldPeer)});
  `,
    );
    await writeFile(
      join(project, ".acpxrc.json"),
      JSON.stringify({
        agents: {
          codex: { argv: [process.execPath, instrumented, "codex"] },
          claude: { argv: [process.execPath, instrumented, "claude"] },
        },
      }),
    );
    const prompt = "private instruction";
    const request = [...dispatch, "--request-id", "retry"];
    const args = [...request, "--prompt", prompt];
    const wait = [
      "sessions",
      "wait",
      "--request-id",
      "retry",
      "--timeout-ms",
      "5000",
      "--include-response",
    ];
    try {
      const lost = await run(args, "", { pipeline: '"$@" | true' });
      expect(lost.code).toBe(1);
      expect(lost.err).toContain("EPIPE");
      const [first, second] = await Promise.all([json(args), json(args)]);
      expect(second).toEqual(first);
      for (const conflictArgs of [
        [...request, "--prompt", "different"],
        args.map((value) => (value === "codex" ? "claude" : value)),
        [...args, "--model", "alternate"],
        [...args, "--effort", "high"],
        [...args, "--mode", "read-only"],
        [...args, "--allow", "read"],
        [...args, "--permission-mode", "caller"],
        replaceOption(args, "--cwd", home),
      ]) {
        const conflict = await run(conflictArgs);
        expect(conflict.code).toBe(1);
        expect(JSON.parse(conflict.out)).toMatchObject({
          sessionId: null,
          failure: { code: "request_id_conflict" },
        });
        expect(conflict.out + conflict.err).not.toContain(prompt);
      }
      const record = await registrationName();
      const { fingerprint } = await Bun.file(
        join(home, "request-registrations", record),
      ).json();
      expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
      // A conflicting caller arriving beside a matching one still learns
      // nothing about the registered request.
      const [matching, clashing] = await Promise.all([
        run(args),
        run([...request, "--prompt", "concurrent difference"]),
      ]);
      expect(matching.code, matching.err).toBe(0);
      expect(JSON.parse(matching.out).sessionId).toBe(first.sessionId);
      expect(clashing.code).toBe(1);
      expect(JSON.parse(clashing.out)).toMatchObject({
        sessionId: null,
        failure: { code: "request_id_conflict" },
      });
      for (const secret of [prompt, fingerprint])
        expect(clashing.out + clashing.err).not.toContain(secret);

      const foreign = await run(args, "", {
        env: { CLAUDE_CODE_SESSION_ID: "another-caller" },
      });
      expect(foreign.code).toBe(1);
      expect(JSON.parse(foreign.out)).toMatchObject({
        sessionId: null,
        failure: { code: "request_id_conflict" },
      });
      expect(foreign.out + foreign.err).not.toContain(first.sessionId);
      await writeFile(join(project, "release"), "");
      expect((await json(wait)).sessions).toMatchObject([
        {
          id: first.sessionId,
          response: `α\r\n${prompt}`,
          status: "completed",
        },
      ]);
      expect(await json(args)).toEqual(first);
      expect(await readFile(join(project, "starts"), "utf8")).toBe("start\n");

      const git = (...flags: string[]) =>
        execFileSync("git", flags, { cwd: project, encoding: "utf8" }).trim();
      git("init", "--quiet", "--template=");
      git("add", "release");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "Fixture",
      );
      const concurrent = [
        ...args.map((value) => (value === "retry" ? "fresh-race" : value)),
        "--worktree",
        "single-checkout",
      ];
      const [left, right] = await Promise.all([
        json(concurrent),
        json(concurrent),
      ]);
      expect(left).toEqual(right);
      expect(left.sessionId).not.toBe(first.sessionId);
      await json(["sessions", "wait", left.sessionId, "--timeout-ms", "5000"]);
      expect(
        git("branch", "--list", "taube/*", "--format=%(refname:short)"),
      ).toBe("taube/single-checkout");
      expect(await readFile(join(left.worktree.path, "starts"), "utf8")).toBe(
        "start\n",
      );
    } finally {
      await writeFile(join(project, "release"), "");
    }
  },
  scaled(30_000),
);

test("a dead worker before start is replaced under its published receipt", async () => {
  await adapter(peer);
  const preload = join(home, "exit-after-receipt.cjs");
  await writeFile(
    preload,
    `
    if (process.argv.includes("_dispatch-worker")) {
      const send = process.send.bind(process);
      process.send = (message, handle, options, callback) =>
        send(message, handle, options, error => {
          if (message.status === "registered") process.exit(88);
          callback?.(error);
        });
    }
  `,
  );
  const request = [
    ...dispatch,
    "--request-id",
    "unstarted",
    "--prompt",
    "once",
  ];
  const first = await run(request, "", {
    env: { NODE_OPTIONS: `--require "${preload}"` },
  });
  expect(first.code, first.err).toBe(0);
  const receipt = JSON.parse(first.out);
  const [name] = await readdir(join(home, "sessions"));
  const file = join(home, "sessions", name);
  const { owner } = await Bun.file(file).json();
  const deadline = Date.now() + scaled(5_000);
  while (!(await ownerIsDead(owner)) && Date.now() < deadline) await delay(25);
  expect(await ownerIsDead(owner)).toBe(true);
  expect(await json(request)).toEqual(receipt);
  const result = await json([
    "sessions",
    "wait",
    "--request-id",
    "unstarted",
    "--include-response",
    "--timeout-ms",
    "5000",
  ]);
  expect(result.sessions).toMatchObject([
    {
      id: receipt.sessionId,
      status: "completed",
      response: expect.stringContaining('"instruction":"once"'),
    },
  ]);
  const history = await json(["sessions", "turns", receipt.sessionId]);
  expect(history.turns).toHaveLength(1);
});

test("retry recovers the winning session when the worker dies before receipt publication", async () => {
  await adapter(peer);
  const preload = join(home, "exit-before-receipt.cjs");
  await writeFile(
    preload,
    `
    if (process.argv.includes("_dispatch-worker")) {
      const fs = require("node:fs/promises");
      const open = fs.open;
      fs.open = (path, flag, ...args) => {
        if (flag === "ax" && path.endsWith(".ndjson")) process.exit(88);
        return open(path, flag, ...args);
      };
      require("node:module").syncBuiltinESMExports();
    }
  `,
  );
  const request = [
    ...dispatch,
    "--request-id",
    "before-receipt",
    "--prompt",
    "once",
  ];
  const first = await run(request, "", {
    env: { NODE_OPTIONS: `--require "${preload}"` },
  });
  expect(first.code).toBe(1);
  expect(first.out).toBe("");
  const [name] = await readdir(join(home, "sessions"));
  const { session, owner } = await Bun.file(
    join(home, "sessions", name),
  ).json();
  const deadline = Date.now() + scaled(5_000);
  while (!(await ownerIsDead(owner)) && Date.now() < deadline) await delay(25);
  const receipt = await json(request);
  expect(receipt.sessionId).toBe(session.id);
  const waited = await json([
    "sessions",
    "wait",
    receipt.sessionId,
    "--timeout-ms",
    "5000",
  ]);
  expect(waited.sessions).toMatchObject([
    { id: receipt.sessionId, status: "completed", turnNumber: 1 },
  ]);
});

async function registrationName() {
  const names = await readdir(join(home, "request-registrations"));
  const records = names.filter((name) => name.endsWith(".json"));
  expect(records).toHaveLength(1);
  return records[0];
}

const registrationCrashPreload = `
  if (process.argv.includes("_dispatch-worker")) {
    const boundary = process.env.FIXTURE_CRASH_BOUNDARY;
    const fs = require("node:fs/promises");
    const { basename, dirname } = require("node:path");
    const { syncBuiltinESMExports } = require("node:module");
    const { open, rename, link, writeFile } = fs;
    const crashAfter = async (target) => {
      const dir = await open(dirname(target), "r");
      await dir.sync();
      await dir.close();
      process.exit(88);
    };
    fs.rename = async (from, to) => {
      const privateRecord = to.includes("/request-registrations/") && to.endsWith(".json");
      const state = privateRecord && JSON.parse(await fs.readFile(from, "utf8"));
      const phase = state && state.phase;
      await rename(from, to);
      if ((boundary === "reservation" && phase === "reserved") ||
          (boundary === "start" && phase === "started") ||
          (boundary === "checkout-intent" && state.checkoutStarted) ||
          (boundary === "checkout-marker" && to.endsWith("/taube.json")))
        await crashAfter(to);
    };
    fs.link = async (from, to) => {
      if (boundary === "lease" && to.includes("/sessions/request-")) process.exit(88);
      await link(from, to);
      if (boundary === "winner" && to.includes("/sessions/request-")) await crashAfter(to);
    };
    fs.writeFile = (path, ...args) => {
      if (boundary === "unmarked-checkout" && typeof path === "string" &&
          basename(path).startsWith("taube.") && path.endsWith(".tmp")) process.exit(88);
      return writeFile(path, ...args);
    };
    syncBuiltinESMExports();
  }
`;

test.each([
  ["reservation", true, false],
  ["lease", false, false],
  ["winner", true, true],
  ["checkout-intent", false, true],
  ["unmarked-checkout", false, true],
  ["checkout-marker", true, true],
  ["start", false, false],
] as const)(
  "registration crash at %s preserves the winning identity",
  async (boundary, recovers, worktree) => {
    await adapter(peer);
    const git = (...flags: string[]) =>
      execFileSync("git", flags, { cwd: project, encoding: "utf8" }).trim();
    if (worktree) {
      git("init", "--quiet", "--template=");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "--no-gpg-sign",
        "-qm",
        "Fixture",
      );
    }
    const preload = join(home, "registration-crash.cjs");
    await writeFile(preload, registrationCrashPreload);
    const request = [
      ...dispatch,
      "--request-id",
      "crash",
      "--prompt",
      "once",
      ...(worktree ? ["--worktree", "winner"] : []),
    ];
    const fault = await run(request, "", {
      env: {
        NODE_OPTIONS: `--require "${preload}"`,
        FIXTURE_CRASH_BOUNDARY: boundary,
      },
    });
    expect(fault.code, fault.err).toBe(boundary === "start" ? 0 : 1);
    // A crash can leave an unpublished durableJson write beside the winner.
    await writeFile(
      join(home, "request-registrations", "000.json.stale.tmp"),
      "{",
    );
    const name = await registrationName();
    const path = join(home, "request-registrations", name);
    const original = await Bun.file(path).json();
    const deadline = Date.now() + scaled(5_000);
    while (
      !(await ownerIsDead(original.provisionalOwner)) &&
      Date.now() < deadline
    )
      await delay(25);
    expect(await ownerIsDead(original.provisionalOwner)).toBe(true);
    if (!recovers) {
      const failures = await Promise.all([run(request), run(request)]);
      for (const result of failures) {
        expect(result.code).toBe(1);
        expect(JSON.parse(result.out)).toMatchObject({
          failure: { code: "request_start_uncertain" },
        });
      }
      expect(await Bun.file(path).json()).toEqual(original);
      if (worktree)
        expect(
          git("branch", "--list", "taube/*", "--format=%(refname:short)"),
        ).toBe(boundary === "checkout-intent" ? "" : "taube/winner");
      return;
    }
    const [left, right] = await Promise.all([json(request), json(request)]);
    expect(right).toEqual(left);
    expect(left.sessionId).toBe(original.sessionId);
    const waited = await json([
      "sessions",
      "wait",
      left.sessionId,
      "--timeout-ms",
      "5000",
    ]);
    expect(waited.sessions).toMatchObject([
      { id: original.sessionId, status: "completed", turnNumber: 1 },
    ]);
    if (worktree)
      expect(
        git("branch", "--list", "taube/*", "--format=%(refname:short)"),
      ).toBe("taube/winner");
  },
);

test("a named request killed while queued keeps its registration recoverable", async () => {
  await adapter(heldPeer);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ maxSessions: 1 }),
  );
  const request = [...dispatch, "--request-id", "waiting", "--prompt", "hold"];
  const deadline = () => Date.now() + scaled(10_000);
  try {
    // The unnamed run holds the only slot until the fixture is released.
    const holder = await json([...dispatch, "--prompt", "hold"]);
    const slot = join(home, "slots/local/global/0");
    let until = deadline();
    while (!(await Bun.file(slot).exists()) && Date.now() < until)
      await delay(25);
    expect((await Bun.file(slot).json()).sessionId).toBe(holder.sessionId);

    const queued = await json(request);
    expect(queued.queue).toMatchObject({ position: 1, pool: "local" });
    const name = await registrationName();
    const registration = await Bun.file(
      join(home, "request-registrations", name),
    ).json();
    // No adapter can have run yet, so the attempt must not claim a start.
    expect(registration.phase).toBe("registered");
    process.kill(registration.owner, "SIGKILL");
    until = deadline();
    while (
      !(await ownerIsDead(registration.provisionalOwner)) &&
      Date.now() < until
    )
      await delay(25);
    expect(await ownerIsDead(registration.provisionalOwner)).toBe(true);

    const replay = await json(request);
    expect(replay.sessionId).toBe(queued.sessionId);
    await writeFile(join(project, "release"), "");
    const waited = await json([
      "sessions",
      "wait",
      queued.sessionId,
      "--timeout-ms",
      "20000",
    ]);
    expect(waited.sessions).toMatchObject([
      { id: queued.sessionId, status: "completed", turnNumber: 1 },
    ]);
  } finally {
    await writeFile(join(project, "release"), "");
  }
});

test("a detected caller without a harness dispatcher can replay and collect", async () => {
  await adapter(peer);
  // Grok supplies a caller conversation but no dispatcher environment, so the
  // request scope comes from the caller pair on every command that reads it.
  const env = { ...detectedCallerEnv, TAUBE_DISPATCHER: undefined };
  const request = [...dispatch, "--request-id", "detected", "--prompt", "one"];
  const receipt = JSON.parse((await run(request, "", { env })).out);
  expect(receipt.status).toBe("registered");
  const replay = await run(request, "", { env });
  expect(replay.code, replay.err).toBe(0);
  expect(JSON.parse(replay.out).sessionId).toBe(receipt.sessionId);
  const waited = await run(
    ["sessions", "wait", "--request-id", "detected", "--timeout-ms", "5000"],
    "",
    { env },
  );
  expect(waited.code, waited.err).toBe(0);
  expect(JSON.parse(waited.out).sessions).toMatchObject([
    { id: receipt.sessionId, status: "completed" },
  ]);

  const id = receipt.sessionId;
  const named = (...args: string[]) => [...args, "--request-id", "detected"];
  // Every command that accepts --request-id reaches the registration. Each
  // reply names the resolved session or request, so none of them can pass by
  // reporting an unidentified dispatcher instead.
  const resolved: [
    string[],
    (result: Awaited<ReturnType<typeof run>>) => void,
  ][] = [
    [
      named("sessions", "turns"),
      ({ code, out }) => {
        expect(code).toBe(0);
        expect(JSON.parse(out)).toMatchObject({
          sessionId: id,
          available: true,
        });
      },
    ],
    [
      named("sessions", "watch", "--once"),
      ({ code, out }) => {
        expect(code).toBe(0);
        expect(JSON.parse(out.trimEnd().split("\n")[0])).toMatchObject({
          type: "status",
          session: { id },
        });
      },
    ],
    [
      named("sessions", "wait", id, "--timeout-ms", "5000"),
      ({ code, out }) => {
        expect(code).toBe(0);
        expect(JSON.parse(out).sessions).toMatchObject([{ id }]);
      },
    ],
    [
      named("sessions", "compact"),
      ({ err }) => expect(err).toContain("Session detected is completed."),
    ],
    [
      named("sessions", "stop"),
      ({ err }) => expect(err).toContain("Session detected is completed."),
    ],
    [
      named("sessions", "send", "--prompt", "two"),
      ({ err }) => {
        expect(err).toContain("Session detected is completed.");
        expect(err).toContain(`sessions resume ${id}`);
      },
    ],
    [
      named("sessions", "send", "--interrupt"),
      ({ out }) =>
        expect(JSON.parse(out)).toMatchObject({
          sessionId: id,
          code: "not_running",
        }),
    ],
    [
      named("sessions", "continue", "--prompt", "three"),
      ({ err }) => expect(err).toContain(`Session ${id} is completed.`),
    ],
    [
      named("sessions", "resume", "--prompt", "four"),
      ({ err }) => expect(err).toContain("session/load or session/resume"),
    ],
  ];
  for (const [args, assert] of resolved) {
    const result = await run(args, "", { env });
    expect(result.err + result.out, `taube ${args.join(" ")}`).not.toContain(
      "Could not identify the current dispatcher",
    );
    assert(result);
  }
});

test("pruning retires a replay record and frees the explicit request ID", async () => {
  await adapter(peer);
  const request = [...dispatch, "--request-id", "pruned", "--prompt", "one"];
  const first = await json(request);
  await json(["sessions", "wait", first.sessionId, "--timeout-ms", "5000"]);
  const [name] = await readdir(join(home, "sessions"));
  const snapshot = await readFile(join(home, "sessions", name), "utf8");
  expect(snapshot).not.toContain("fingerprint");
  const registration = join(home, "request-registrations", name);
  expect((await Bun.file(registration).stat()).mode & 0o777).toBe(0o600);
  const backup = await readFile(registration);
  await rm(registration);
  const lostBinding = await run(request);
  expect(lostBinding.code).toBe(1);
  expect(JSON.parse(lostBinding.out)).toMatchObject({
    failure: { code: "receiver_home_unverified" },
  });
  expect(await readFile(join(home, "sessions", name), "utf8")).toBe(snapshot);
  await writeFile(registration, backup, { mode: 0o600 });
  const aged = JSON.parse(snapshot);
  aged.session.startedAt = "2020-01-01T00:00:00.000Z";
  aged.session.finishedAt = "2020-01-01T00:01:00.000Z";
  await writeFile(join(home, "sessions", name), JSON.stringify(aged));
  expect(
    await json(["sessions", "prune", "--older-than", "1d", "--apply"]),
  ).toMatchObject({ deletedCount: 1 });
  expect(await Bun.file(registration).exists()).toBe(false);
  const later = await json(request);
  expect(later.sessionId).not.toBe(first.sessionId);
  await json(["sessions", "wait", later.sessionId, "--timeout-ms", "5000"]);
});

test(
  "detached stop leaves registration successful and wait reports exit 130",
  async () => {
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
      expect(waited.sessions[0].failure).toBeUndefined();
      expect(waited.sessions).toMatchObject([
        {
          id: receipt.sessionId,
          status: "interrupted",
          exitCode: 130,
          error: "Interrupted by session stop request.",
        },
      ]);
    } finally {
      await writeFile(join(project, "release"), "");
    }
  },
  scaled(45_000),
);

test(
  "overlapping permissions retain their expiry and clear the marker after the last decision",
  async () => {
    await adapter(peer);
    const started = Date.now();
    const { sessionId } = await json([
      ...dispatch,
      "--permission-mode",
      "caller",
      "--prompt",
      "overlapping permissions",
    ]);
    const list = ["sessions", "permissions", sessionId];
    const turns = ["sessions", "turns", sessionId];
    const allow = (id: string) =>
      json(["sessions", "permission", sessionId, id, "--option", "allow_once"]);
    try {
      const {
        requests: [first],
      } = await json([...list, "--wait"]);
      const checkExpiry = (entry: { expiresAt: string }, since: number) => {
        const ms = Date.parse(entry.expiresAt);
        expect(new Date(ms).toISOString()).toBe(entry.expiresAt);
        expect(ms).toBeGreaterThanOrEqual(since + 60_000);
        expect(ms).toBeLessThanOrEqual(Date.now() + 60_000);
      };
      checkExpiry(first, started);
      expect((await json(turns)).permissionPending).toBe(true);
      const secondStarted = Date.now();
      await writeFile(join(project, "second-request"), "");
      let requests = (await json(list)).requests;
      while (requests.length < 2 && Date.now() < secondStarted + 5000) {
        await delay(20);
        requests = (await json(list)).requests;
      }
      expect(requests).toHaveLength(2);
      expect(requests[0]).toEqual(first);
      const second = requests[1];
      checkExpiry(second, secondStarted);
      await allow(first.requestId);
      expect(await json(list)).toEqual({ requests: [second] });
      expect((await json(turns)).permissionPending).toBe(true);
      await allow(second.requestId);
      expect(await json(list)).toEqual({ requests: [] });
      const settled = await json(turns);
      expect(settled).not.toHaveProperty("permissionPending");
      const [a, b] = settled.turns[0].events.filter(
        (e: { type: string }) => e.type === "permission",
      );
      expect(a.requestId).toBe(first.requestId);
      expect(b.requestId).toBe(second.requestId);
      const listed = await json(["sessions", "list"]);
      expect(
        listed.sessions.find((s: { id: string }) => s.id === sessionId).timing
          .permissionWaitMs,
      ).toBe(Date.parse(b.decidedAt) - Date.parse(a.at));
    } finally {
      await writeFile(join(project, "finish-turn"), "");
      await writeFile(join(project, "second-request"), "");
      await run(["sessions", "wait", sessionId, "--timeout-ms", "5000"]);
    }
  },
  scaled(20_000),
);

// Other callers, other dispatchers, unoffered options and conflicting flags
// cannot answer the request; only one of two competing answers wins.
async function expectOnlyOneCallerAnswer(
  list: string[],
  resolve: string[],
  allow: string[],
) {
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
}

async function terminateSessionOwner() {
  const [name] = await readdir(join(home, "sessions"));
  const { owner } = await Bun.file(join(home, "sessions", name)).json();
  process.kill(owner.pid, "SIGTERM");
}

async function applyCallerDecision(
  decision: string,
  list: string[],
  resolve: string[],
  allow: string[],
) {
  if (decision === "allow_once")
    return expectOnlyOneCallerAnswer(list, resolve, allow);
  if (decision === "abort") return terminateSessionOwner();
  expect(
    await json([
      ...resolve,
      ...(decision === "cancel" ? ["--cancel"] : ["--option", decision]),
    ]),
  ).toEqual({ accepted: true });
}

function expectCallerDecisionResult(
  session: {
    status: string;
    failure: { code: string };
    response: string;
  },
  decision: string,
) {
  if (decision === "abort") {
    expect(session.status).toBe("interrupted");
    return;
  }
  if (decision === "cancel") {
    expect(session.failure.code).toBe("permission_required");
    expect(JSON.parse(session.response)).toEqual({ outcome: "cancelled" });
    return;
  }
  expect(session.status).toBe("completed");
  expect(JSON.parse(session.response)).toEqual({
    outcome: "selected",
    optionId: decision,
  });
}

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
    const { requests } = await json([...list, "--wait"]);
    expect(requests).toEqual([
      {
        requestId: expect.any(String),
        expiresAt: expect.any(String),
        toolKind: "edit",
        toolTitle: "Apply patch",
        description: `Apply patch (edit)\nPaths: ${join(project, "fixture.txt")}`,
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
    await applyCallerDecision(decision, list, resolve, allow);
    const waited = await run([
      "sessions",
      "wait",
      sessionId,
      "--timeout-ms",
      "5000",
      "--include-response",
    ]);
    const [session] = JSON.parse(waited.out).sessions;
    const history = await json(["sessions", "turns", sessionId]);
    const cancelled = ["cancel", "abort"].includes(decision);
    expect(
      history.turns[0].events.filter(
        (e: { type: string }) => e.type === "permission",
      ),
    ).toMatchObject([
      {
        requestId: requests[0].requestId,
        expiresAt: requests[0].expiresAt,
        decidedAt: expect.any(String),
        decidedBy: decision === "abort" ? "runner" : "caller",
        outcome: cancelled ? "cancelled" : "selected",
        optionId: cancelled ? null : decision,
      },
    ]);
    expectCallerDecisionResult(session, decision);
    expect((await run(allow)).code).toBe(1);
    expect(await readdir(join(home, "permissions"))).toEqual([]);
  },
  scaled(20_000),
);

test.skipIf(process.platform !== "linux")(
  "SIGKILL reports a stopped permission worker and apply prunes its descriptor",
  async () => {
    await adapter(peer);
    const { sessionId } = await json([
      ...dispatch,
      "--request-id",
      randomUUID(),
      "--permission-mode",
      "caller",
      "--prompt",
      "caller permission",
    ]);
    const records = (await readdir(join(home, "sessions"))).filter((name) =>
      /^request-[\da-f]{64}\.json$/.test(name),
    );
    expect(records).toHaveLength(1);
    const [name] = records;
    const record = Bun.file(join(home, "sessions", name));
    const { owner, session } = await record.json();
    expect(session.id).toBe(sessionId);
    expect(await realpath(`/proc/${owner.pid}/cwd`)).toBe(home);
    const list = ["sessions", "permissions", sessionId];
    const prune = ["sessions", "prune", "--mine", "--older-than", "1d"];
    const descriptors = join(home, "permissions");
    try {
      expect((await json([...list, "--wait"])).requests).toHaveLength(1);
      await json([...prune, "--apply"]);
      expect(await readdir(descriptors)).toHaveLength(1);
    } finally {
      if (!(await ownerIsDead(owner))) process.kill(owner.pid, "SIGKILL");
    }
    const deadline = Date.now() + 5000;
    while (!(await ownerIsDead(owner)) && Date.now() < deadline)
      await delay(25);
    expect(await ownerIsDead(owner)).toBe(true);

    const dead = await json(["sessions", "turns", sessionId]);
    expect(dead.turns[0].events).toMatchObject([
      {
        type: "permission",
        outcome: "cancelled",
        decidedBy: "runner",
        decidedAt: expect.any(String),
      },
    ]);

    // Older caller-permission workers wrote the same descriptor without
    // saving permissionMode in the session record.
    const stored = await record.json();
    delete stored.session.permissionMode;
    await Bun.write(record, JSON.stringify(stored));

    await json(prune);
    await json([
      ...prune.slice(0, 2),
      "--dispatcher",
      "other",
      ...prune.slice(3),
      "--apply",
    ]);
    expect(await readdir(descriptors)).toHaveLength(1);
    const reply = await run(list);
    expect(reply.code).toBe(1);
    expect(reply.err).toBe("taube: The session worker is no longer running.\n");
    expect((await json([...prune, "--apply"])).deletedCount).toBe(0);
    expect(await readdir(descriptors)).toEqual([]);
    expect(await readdir(join(home, "sessions"))).toContain(name);
  },
  scaled(45_000),
);

test.each(["cancel", "deny_always", "deny"])(
  "caller rejection %s only affects cancellation of the same turn",
  async (optionId) => {
    await adapter(peer);
    const cancelsSameTurn = optionId !== "deny";
    const { sessionId } = await json([
      ...dispatch,
      "--permission-mode",
      "caller",
      "--prompt",
      cancelsSameTurn ? "cancel on reject" : "caller permission",
    ]);
    const {
      requests: [request],
    } = await json(["sessions", "permissions", sessionId, "--wait"]);
    if (!cancelsSameTurn) {
      await json(["sessions", "send", sessionId, "--prompt", "cancelled"]);
    }
    expect(
      await json([
        "sessions",
        "permission",
        sessionId,
        request.requestId,
        "--option",
        optionId,
      ]),
    ).toEqual({ accepted: true });
    const { sessions } = await json([
      "sessions",
      "wait",
      sessionId,
      "--timeout-ms",
      "5000",
    ]);
    expect(sessions).toMatchObject([
      cancelsSameTurn
        ? {
            status: "failed",
            exitCode: 1,
            failure: {
              code: "permission_rejected",
              toolKind: "edit",
              toolTitle: "Apply patch",
            },
          }
        : {
            status: "interrupted",
            exitCode: 130,
            failure: { code: "stop_reason", stopReason: "cancelled" },
          },
    ]);
  },
  scaled(60_000),
);

test(
  "finishing the ACP turn invalidates a displayed external-write request",
  async () => {
    await adapter(peer);
    const { sessionId } = await json([
      ...dispatch,
      "--permission-mode",
      "caller",
      "--prompt",
      "finish pending push",
    ]);
    const list = ["sessions", "permissions", sessionId];
    const {
      requests: [request],
    } = await json([...list, "--wait", "--include-action"]);
    expect(request.action).toEqual({
      command: "git push origin HEAD:refs/heads/fixture",
      cwd: project,
    });
    expect((await json(list)).requests[0]).not.toHaveProperty("action");
    await writeFile(join(project, "finish-turn"), "");
    const ended = await run([
      "sessions",
      "wait",
      sessionId,
      "--timeout-ms",
      "5000",
    ]);
    expect(JSON.parse(ended.out).sessions[0].status).toBe("failed");
    expect(
      (
        await run([
          "sessions",
          "permission",
          sessionId,
          request.requestId,
          "--option",
          "allow_once",
        ])
      ).code,
    ).toBe(1);
    expect(
      (await json(["sessions", "turns", sessionId])).turns[0].events,
    ).toMatchObject([
      {
        type: "permission",
        requestId: request.requestId,
        outcome: "cancelled",
        decidedBy: "runner",
        description: expect.stringContaining(request.action.command),
      },
    ]);
  },
  scaled(15000),
);

test(
  "a plain-text external-write question has no ACP permission to answer",
  async () => {
    await adapter(peer);
    const { sessionId } = await json([
      ...dispatch,
      "--permission-mode",
      "caller",
      "--prompt",
      "text-only push",
    ]);
    try {
      const deadline = Date.now() + 5000;
      let turns = "";
      do {
        turns = (await run(["sessions", "turns", sessionId])).out;
        if (turns.includes("May I run git push?")) break;
        await Bun.sleep(50);
      } while (Date.now() < deadline);
      expect(turns).toContain("May I run git push?");
      expect(
        await json(["sessions", "permissions", sessionId, "--include-action"]),
      ).toEqual({ requests: [] });
    } finally {
      await run(["sessions", "stop", sessionId]);
    }
  },
  scaled(15000),
);

const fixturePush = "git push origin HEAD:refs/heads/fixture";

// What the default listing, --include-action and the turn journal show for
// each fixture tool under each target.
function expectedPermission(target: string, tool: string) {
  const claude = target === "claude";
  const paths = [join(project, "fixture.txt")];
  const push = `Command: ${fixturePush}\nDirectory: ${claude ? "unknown (adapter did not report it)" : project}`;
  const write = `Paths: ${paths[0]}`;
  const expectations: Record<
    string,
    {
      action: object | undefined;
      subject: string;
      toolKind: string;
      toolTitle: string;
      event: string;
    }
  > = {
    push: {
      action: claude ? undefined : { command: fixturePush, cwd: project },
      subject: push,
      toolKind: "execute",
      toolTitle: claude ? fixturePush : "Read file",
      event: push,
    },
    write: {
      action: { paths },
      subject: write,
      toolKind: "edit",
      toolTitle: claude ? "Write fixture.txt" : "Apply patch",
      event: write,
    },
    unknown: {
      action: undefined,
      subject: 'Input: {"query": "fixture widget", "token": "[redacted]"}',
      toolKind: "other",
      toolTitle: "Look up fixture",
      event: claude ? "mcp__fixture__lookup" : "other",
    },
  };
  return expectations[tool];
}

test.each([
  ["claude", "push"],
  ["claude", "write"],
  ["claude", "unknown"],
  ["codex", "push"],
  ["codex", "write"],
  ["codex", "unknown"],
])(
  "%s %s permission exposes its subject in the default listing",
  async (target, tool) => {
    await adapter(peer, project, target);
    const { sessionId } = await json([
      "dispatch",
      target,
      "--detach",
      "--cwd",
      project,
      "--permission-mode",
      "caller",
      "--prompt",
      `${tool} permission`,
    ]);
    try {
      const list = ["sessions", "permissions", sessionId];
      const {
        requests: [plain],
      } = await json([...list, "--wait"]);
      const {
        requests: [request],
      } = await json([...list, "--include-action"]);
      const expected = expectedPermission(target, tool);
      expect(request.action).toEqual(expected.action);
      expect(plain).not.toHaveProperty("action");
      expect(plain.description).toEqual(request.description);
      expect(plain.description).toBe(
        `${plain.toolTitle} (${plain.toolKind})\n${expected.subject}`,
      );
      expect(plain.toolKind).toBe(expected.toolKind);
      expect(plain.toolTitle).toBe(expected.toolTitle);
      expect(plain.description).not.toMatch(/PRIVATE_INPUT|PRIVATE_TOKEN/);
      const snapshot = await json(["sessions", "turns", sessionId]);
      const event = snapshot.turns[0].events.find(
        (e: { type: string }) => e.type === "permission",
      );
      expect(event).toMatchObject({
        outcome: "pending",
        decidedAt: null,
        decidedBy: null,
        expiresAt: request.expiresAt,
        requestId: request.requestId,
        description: expected.event,
      });
      expect(JSON.stringify(snapshot)).not.toMatch(
        /PRIVATE_INPUT|PRIVATE_TOKEN|fixture widget|PRIVATE_LABEL/,
      );
      const allow = target === "claude" ? "allow-once" : "allow_once";
      expect(
        await json([
          "sessions",
          "permission",
          sessionId,
          request.requestId,
          "--option",
          allow,
        ]),
      ).toEqual({ accepted: true });
      const result = await json([
        "sessions",
        "wait",
        sessionId,
        "--timeout-ms",
        "5000",
        "--include-response",
      ]);
      expect(JSON.parse(result.sessions[0].response)).toEqual({
        outcome: "selected",
        optionId: allow,
      });
    } finally {
      await run(["sessions", "stop", sessionId]);
    }
  },
  scaled(20_000),
);

test.each(["overlay flag", "agent info name", "neither"])(
  "Bash shell input under a different target ID uses the overlay quirk: %s",
  async (source) => {
    const argv = [process.execPath, peer, "claude"];
    if (source === "agent info name")
      argv.push("@agentclientprotocol/claude-agent-acp");
    if (source === "overlay flag") {
      await writeFile(
        join(home, "registry.json"),
        JSON.stringify([
          {
            id: "custom-acp",
            name: "Custom ACP",
            version: "1.0.0",
            description: "Local ACP fixture",
            license_url: "https://example.com/license",
            distribution: { npx: { package: "custom-acp@1.0.0" } },
            "x-taube": { argv, quirks: ["claude-shell-input"] },
          },
        ]),
      );
    } else {
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({ agents: { "custom-acp": { argv } } }),
      );
    }
    const { sessionId } = await json([
      "dispatch",
      "custom-acp",
      "--detach",
      "--cwd",
      project,
      "--permission-mode",
      "caller",
      "--prompt",
      "bash with cwd",
    ]);
    try {
      const {
        requests: [request],
      } = await json([
        "sessions",
        "permissions",
        sessionId,
        "--wait",
        "--include-action",
      ]);
      expect(request.action).toEqual(
        source === "neither"
          ? undefined
          : {
              command: "echo fixture",
              cwd: project,
              title: "echo fixture",
              description: "Publish fixture branch",
            },
      );
    } finally {
      await run(["sessions", "stop", sessionId]);
    }
  },
  scaled(20_000),
);

// Writes the Claude configuration of the terminal test and returns its path.
async function writeClaudeSettings(decision: string) {
  const settings = join(home, ".claude");
  await mkdir(settings);
  await writeFile(
    join(settings, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "dark",
      projects: { [project]: { hasTrustDialogAccepted: true } },
    }),
  );
  const ask = decision === "ask";
  const refused = decision === "refused grant";
  await writeFile(
    join(settings, "settings.json"),
    JSON.stringify({
      tui: "fullscreen",
      ...(decision === "classic hook" && {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  if: "Bash(git push *)",
                  command: "exit 2",
                },
              ],
            },
          ],
        },
      }),
      permissions: {
        allow: [
          "Bash(taube sessions permissions *)",
          "Bash(taube sessions permission *)",
          ...(ask ? [] : ["Bash(git push origin HEAD:refs/heads/fixture)"]),
          ...(refused ? [] : ["mcp__taube__grant_once"]),
        ],
        ask: ask ? ["Bash(git push *)"] : [],
        deny: [
          "Bash(gh pr create *)",
          ...(refused ? ["mcp__taube__grant_once"] : []),
        ],
      },
    }),
  );
  return settings;
}

// Keep an accidental execution local and observable, even if a future
// change mistakenly sends the child's command to the parent's Bash tool.
async function writeExternalWriteTraps() {
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("The native terminal test requires git.");
  const trap = 'echo attempted >> "$HOME/external-write-attempt"; exit 91';
  await writeFile(
    join(home, "git"),
    `#!/bin/sh\nif [ "$1" = push ]; then ${trap}; fi\nexec "$TAUBE_FIXTURE_GIT" "$@"\n`,
    { mode: 0o700 },
  );
  await writeFile(
    join(home, "gh"),
    `#!/bin/sh\nif [ "$1 $2" = "pr create" ]; then ${trap}; fi\nexit 1\n`,
    { mode: 0o700 },
  );
  return realGit;
}

function claudeTerminal(env: NodeJS.ProcessEnv) {
  function local(command: string, args: string[]) {
    return execFileSync(command, args, {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: scaled(10000),
    });
  }
  function tmux(...args: string[]) {
    return local("tmux", ["-S", join(home, "tty"), "-f", "/dev/null", ...args]);
  }
  async function waitForScreen(pattern: RegExp) {
    const deadline = Date.now() + 12000;
    let screen: string;
    do {
      screen = tmux("capture-pane", "-p");
      if (pattern.test(screen)) return;
      await Bun.sleep(200);
    } while (Date.now() < deadline);
    throw new Error(`Claude terminal did not show ${pattern}\n${screen}`);
  }
  return { local, tmux, waitForScreen };
}

type ClaudeTerminal = ReturnType<typeof claudeTerminal>;

// Creates the project repository and, for a linked worktree, its worktree.
function initDelegatedRepository(
  { local }: ClaudeTerminal,
  linked: boolean,
  delegatedCwd: string,
) {
  local("git", ["init", "--quiet", "--template="]);
  if (!linked) return;
  local("git", [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-qm",
    "Fixture",
  ]);
  local("git", ["worktree", "add", "--quiet", "--detach", delegatedCwd]);
  const commonDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  expect(local("git", ["-C", delegatedCwd, ...commonDir])).toBe(
    local("git", commonDir),
  );
}

async function expectDelegatedPush(
  record: { dispatcherCwd: string; cwd: string },
  session: string,
  caller: string,
  delegatedCwd: string,
) {
  expect(record.dispatcherCwd).toBe(project);
  expect(record.cwd).toBe(delegatedCwd);
  const pending = await run(
    ["sessions", "permissions", session, "--wait", "--include-action"],
    "",
    { env: { CLAUDE_CODE_SESSION_ID: caller } },
  );
  expect(pending.code, pending.err).toBe(0);
  expect(JSON.parse(pending.out).requests[0].action).toEqual({
    command: "git push origin HEAD:refs/heads/fixture",
    cwd: delegatedCwd,
  });
}

// Answers the permission dialog by keyboard; "stop" stops the job first.
async function answerTerminalDialog(
  { tmux, waitForScreen }: ClaudeTerminal,
  decision: string,
  session: string,
) {
  await waitForScreen(/Command: git push origin HEAD:refs\/heads\/fixture/);
  if (decision === "stop") await json(["sessions", "stop", session]);
  for (const key of ["Tab", "Enter"]) {
    await Bun.sleep(400);
    tmux("send-keys", key);
  }
}

// Opt-in because this exercises a real terminal and the installed host binary.
test.skipIf(process.env.TAUBE_TEST_CLAUDE_TUI !== "1").each([
  {
    mode: "default",
    prompt: "push permission",
    decision: "click",
    optionId: "allow_once",
  },
  {
    mode: "auto",
    prompt: "push permission",
    decision: "allow",
    optionId: "allow_once",
  },
  {
    mode: "auto",
    prompt: "push permission",
    decision: "ask",
    optionId: "allow_once",
  },
  {
    mode: "auto",
    prompt: "push permission",
    decision: "refused grant",
    optionId: "deny",
  },
  {
    mode: "default",
    prompt: "push permission",
    decision: "stop",
    optionId: "",
  },
  {
    mode: "auto",
    prompt: "push permission",
    decision: "classic hook",
    optionId: "deny",
  },
  {
    mode: "auto",
    prompt: "push permission",
    decision: "linked worktree refusal",
    optionId: "deny",
  },
  { mode: "auto", prompt: "pr permission", decision: "deny", optionId: "deny" },
])(
  "Claude terminal forwards $decision for $prompt in $mode mode",
  async ({ mode, prompt, decision, optionId }) => {
    const linked = decision === "linked worktree refusal";
    const delegatedCwd = linked ? join(home, "linked worktree") : project;
    const caller = randomUUID();
    const settings = await writeClaudeSettings(decision);
    const realGit = await writeExternalWriteTraps();
    const env = {
      PATH: `${home}:${process.env.PATH}`,
      GIT_CEILING_DIRECTORIES: home,
      TAUBE_FIXTURE_GIT: realGit,
      HOME: home,
      TMPDIR: home,
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
      SHELL: "/bin/bash",
      CLAUDE_CONFIG_DIR: settings,
      LOSOFT_TAUBE_HOME: home,
      TAUBE_DISPATCHER: "caller",
      ANTHROPIC_AUTH_TOKEN: "synthetic",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    };
    const terminal = claudeTerminal(env);
    const { local, tmux, waitForScreen } = terminal;
    if (linked || decision === "allow")
      initDelegatedRepository(terminal, linked, delegatedCwd);
    await adapter(peer, delegatedCwd);
    // Install into the fixture's home so Claude writes generated mod types there.
    local("claude", ["plugin", "marketplace", "add", root]);
    local("claude", ["plugin", "install", "taube@taube-plugins"]);
    tmux(
      "new-session",
      "-d",
      "-x",
      "125",
      "-y",
      "40",
      "claude",
      "--strict-mcp-config",
      "--setting-sources",
      "user",
      "--session-id",
      caller,
      "--model",
      "haiku",
      "--permission-mode",
      mode,
    );
    let session: string | undefined;
    try {
      await waitForScreen(
        mode === "auto" ? /auto mode on/i : /manual mode on|for shortcuts/,
      );
      tmux("send-keys", "-l", "!");
      await Bun.sleep(300);
      tmux(
        "send-keys",
        "-l",
        `taube dispatch codex --detach --permission-mode caller${linked ? " --cwd '../linked worktree'" : ""} --prompt '${prompt}'`,
      );
      await waitForScreen(/--prompt '(push|pr) permission'/);
      await Bun.sleep(650);
      tmux("send-keys", "Enter");
      await waitForScreen(/registered/);
      const {
        sessions: [record],
      } = await json(["sessions", "list"]);
      session = record.id as string;
      expect(record.caller).toMatchObject({
        host: "claude",
        conversationId: caller,
      });
      if (linked || decision === "allow")
        await expectDelegatedPush(record, session, caller, delegatedCwd);
      tmux("send-keys", "-l", `/taube-permissions ${session}`);
      await waitForScreen(new RegExp(`/taube-permissions ${session}`));
      await Bun.sleep(650);
      tmux("send-keys", "Enter");
      if (["click", "ask", "stop"].includes(decision))
        await answerTerminalDialog(terminal, decision, session);
      if (decision === "stop") {
        await waitForScreen(/No confirmation from Taube/);
        expect((await run(["sessions", "permissions", session])).code).toBe(1);
        return;
      }
      const result = await json([
        "sessions",
        "wait",
        session,
        "--timeout-ms",
        "5000",
        "--include-response",
      ]);
      expect(
        result.sessions[0]?.response,
        tmux("capture-pane", "-p"),
      ).toBeTruthy();
      expect(JSON.parse(result.sessions[0].response)).toEqual({
        outcome: "selected",
        optionId,
      });
    } finally {
      if (session) await run(["sessions", "stop", session]);
      tmux("kill-session");
      expect(
        await Bun.file(join(home, "external-write-attempt")).exists(),
      ).toBe(false);
    }
  },
  scaled(60000),
);

test.each(["foreground", "detached"])(
  "%s result write failure preserves run status",
  async (mode) => {
    await adapter(peer);
    const preload = join(home, "exit.cjs");
    await writeFile(
      preload,
      `if (process.argv[2] === "_dispatch-worker") process.on("exit", code => require("node:fs").writeFileSync("worker-exit", String(code)));`,
    );
    const result = await run(
      [
        ...(mode === "detached" ? dispatch : foreground),
        "--output",
        "json",
        "--prompt",
        "hello",
        "--result-file",
        "project dir",
      ],
      "",
      { env: { NODE_OPTIONS: `--require "${preload}"` } },
    );
    const envelope = JSON.parse(result.out);
    const detached = mode === "detached";
    expect(result.code).toBe(detached ? 0 : 1);
    const [record] = (await json(["sessions", "wait", envelope.sessionId]))
      .sessions;
    expect(record).toMatchObject({
      status: "completed",
      resultFile: null,
      resultFileSource: null,
    });
    expect(record.failure).toBeUndefined();
    expect(envelope.failure).toBeUndefined();
    expect(typeof record.resultFileError).toBe("string");
    expect(
      (await json(["sessions", "list", "--mine"])).sessions[0].resultFileError,
    ).toBe(record.resultFileError);
    if (detached) {
      for (
        let i = 0;
        i < 100 && !(await Bun.file(join(home, "worker-exit")).exists());
        i++
      )
        await delay(20);
      expect(await Bun.file(join(home, "worker-exit")).text()).toBe("1");
    } else {
      expect(result.err).toContain(
        `taube: could not write result file ${project}: ${record.resultFileError}`,
      );
      expect(envelope.resultFileError).toBe(record.resultFileError);
    }
  },
);

test("result file exists at the terminal record publication barrier", async () => {
  await adapter(peer);
  const preload = join(home, "barrier.cjs");
  await writeFile(
    preload,
    `
    const fs = require("node:fs/promises");
    const rename = fs.rename;
    fs.rename = async function(from, to) {
      if (to.endsWith(".json") && to.includes("/sessions/") && JSON.parse(await fs.readFile(from)).session.status === "completed") {
        await fs.writeFile("at-barrier", "");
        for (let i = 0; i < 500 && !require("node:fs").existsSync("release"); ++i)
          await new Promise(resolve => setTimeout(resolve, 20));
      }
      return rename(from, to);
    };
    require("node:module").syncBuiltinESMExports();
  `,
  );
  const job = run(
    [
      ...foreground,
      "--result-file",
      "answer",
      "--prompt",
      "hello",
      "--output",
      "json",
    ],
    "",
    { env: { NODE_OPTIONS: `--require "${preload}"` } },
  );
  try {
    for (
      let i = 0;
      i < 250 && !(await Bun.file(join(home, "at-barrier")).exists());
      i++
    )
      await delay(20);
    expect(await Bun.file(join(home, "at-barrier")).exists()).toBe(true);
    expect(JSON.parse(await readFile(join(home, "answer"), "utf8")).cwd).toBe(
      project,
    );
    expect(
      (await json(["sessions", "list", "--mine"])).sessions[0].status,
    ).toBe("running");
  } finally {
    await writeFile(join(home, "release"), "");
    expect((await job).code).toBe(0);
  }
});

test("limited dispatch receipts, FIFO admission, filters, stop and queue timeout", async () => {
  await adapter(heldPeer);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ maxSessions: 2 }),
  );
  const start = (...flags: string[]) =>
    json([...dispatch, "--prompt", "hold", ...flags]);
  const wait = (id: string) =>
    json(["sessions", "wait", id, "--timeout-ms", "10000"]);
  const first = await start(),
    second = await start();
  const third = await start("--permission-mode", "caller"),
    fourth = await start();
  try {
    expect(third).toMatchObject({
      status: "registered",
      queue: { position: 1, pool: "local" },
    });
    expect(fourth.queue.position).toBe(2);
    const queued = await json(["sessions", "list", "--status", "queued"]);
    expect(queued.sessions.map((s: { id: string }) => s.id).sort()).toEqual(
      [third.sessionId, fourth.sessionId].sort(),
    );
    expect(
      (await json(["sessions", "list", "--status", "finished"])).sessions,
    ).toEqual([]);
    expect(
      (await run(["sessions", "wait", third.sessionId, "--timeout-ms", "80"]))
        .code,
    ).toBe(1);
    expect(await readdir(home)).not.toContain("permissions");
    for (const args of [
      ["sessions", "send", third.sessionId, "--prompt", "later"],
      ["sessions", "compact", third.sessionId],
      ["dispatch", "--session", third.sessionId, "--prompt", "later"],
    ]) {
      const result = await run(args);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        `Next: taube sessions wait ${third.sessionId} or taube sessions stop ${third.sessionId}.`,
      );
    }
    for (const action of ["resume", "continue"])
      expect(
        (await run(["sessions", action, third.sessionId, "--prompt", "later"]))
          .code,
      ).toBe(1);
    await json(["sessions", "stop", fourth.sessionId]);
    expect((await wait(fourth.sessionId)).sessions[0]).toMatchObject({
      status: "interrupted",
      exitCode: 130,
      acpSessionId: null,
      runStartedAt: null,
    });
    const timed = await run([
      ...foreground,
      "--queue-timeout-ms",
      "80",
      "--prompt",
      "expire",
      "--output",
      "json",
    ]);
    expect(timed.code).toBe(1);
    expect(timed.err).toContain("position 2 in pool local.");
    const failure = JSON.parse(timed.out);
    expect(failure).toMatchObject({
      failure: { code: "queue_timeout" },
      error: "Queue timeout after 80 ms.",
    });
    expect(
      (await run(["sessions", "send", failure.sessionId, "--prompt", "again"]))
        .err,
    ).toContain("Next: taube dispatch codex.");
    await json(["sessions", "stop", first.sessionId]);
    await wait(first.sessionId);
    const deadline = Date.now() + 5000;
    while (
      (await json(["sessions", "list", "--status", "queued"])).sessions
        .length &&
      Date.now() < deadline
    )
      await delay(30);
    expect(
      (await json(["sessions", "list", "--status", "running"])).sessions
        .map((s: { id: string }) => s.id)
        .sort(),
    ).toEqual([second.sessionId, third.sessionId].sort());
  } finally {
    await writeFile(join(project, "release"), "");
    await Promise.all([
      wait(first.sessionId),
      wait(second.sessionId),
      wait(third.sessionId),
      wait(fourth.sessionId),
    ]);
  }
  const instant = await run([...foreground, "--prompt", "immediate"]);
  expect(instant.code, instant.err).toBe(0);
  expect(instant.err).not.toContain("queued session");
});

async function pausedRunner(phase: string, ...flags: string[]) {
  const result = await run([...dispatch, ...flags, "--prompt", "hold"], "", {
    env: {
      NODE_OPTIONS: `--require="${join(import.meta.dir, "fixtures/slot-barrier.cjs")}"`,
      TAUBE_TEST_SLOT_PHASE: phase,
    },
  });
  expect(result.code, result.err).toBe(0);
  const receipt = JSON.parse(result.out);
  const path = join(home, "sessions", `${receipt.sessionId}.json`);
  const disk = await Bun.file(path).json();
  const marker = join(home, `${phase}-${disk.owner.pid}`);
  const deadline = Date.now() + 5000;
  while (!(await Bun.file(marker).exists()) && Date.now() < deadline)
    await delay(15);
  return {
    id: receipt.sessionId,
    path,
    marker,
    pid: disk.owner.pid,
    barrier: await Bun.file(marker).json(),
  };
}
test
  .skipIf(process.platform !== "linux")
  .each(["creation", "before", "spawned", "published"])(
  "slot crash and spawn fence at %s barrier",
  async (phase) => {
    await adapter(heldPeer);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ maxSessions: 1 }),
    );
    const paused = await pausedRunner(phase);
    const slot = join(home, "slots/local/global/0");
    const next = () =>
      run([
        ...foreground,
        "--queue-timeout-ms",
        "80",
        "--prompt",
        "next",
        "--output",
        "json",
      ]);
    try {
      if (phase === "creation") {
        expect(await Bun.file(slot).exists()).toBe(false);
        expect((await Bun.file(paused.barrier.from).json()).sessionId).toBe(
          paused.id,
        );
        process.kill(paused.pid, "SIGKILL");
      } else if (phase === "spawned") {
        expect((await Bun.file(slot).json()).adapter).toBe("starting");
        process.kill(paused.pid, "SIGKILL");
        expect(JSON.parse((await next()).out).failure.code).toBe(
          "queue_timeout",
        );
        expect((await Bun.file(paused.path).json()).session.failure.code).toBe(
          "owner_lost",
        );
        await json(["sessions", "stop", paused.id, "--force"]);
      } else {
        const raw = await Bun.file(paused.path).json();
        raw.owner.pidNamespace = "foreign";
        await writeFile(paused.path, JSON.stringify(raw));
        await utimes(join(home, "leases", paused.id), new Date(0), new Date(0));
        expect((await json(["sessions", "stop", paused.id])).status).toBe(
          "interrupted",
        );
        if (phase === "published") {
          expect((await Bun.file(slot).json()).adapter).toEqual(paused.barrier);
          process.kill(-paused.barrier.pgid, 0);
          expect(JSON.parse((await next()).out).failure.code).toBe(
            "queue_timeout",
          );
        } else {
          expect((await Bun.file(slot).json()).adapter).toBe(null);
        }
        await writeFile(`${paused.marker}.go`, "");
        const deadline = Date.now() + 5000;
        while ((await Bun.file(slot).exists()) && Date.now() < deadline)
          await delay(25);
        expect(await Bun.file(slot).exists()).toBe(false);
        expect((await Bun.file(paused.path).json()).session.acpSessionId).toBe(
          null,
        );
      }
      await writeFile(join(project, "release"), "");
      expect((await next()).code).toBe(0);
    } finally {
      await writeFile(`${paused.marker}.go`, "");
      await writeFile(join(project, "release"), "");
      if (phase === "spawned") {
        try {
          process.kill(-paused.barrier.pgid, "SIGKILL");
        } catch {}
      }
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "installed-only rechecks the launcher after a detached worker registers",
  async () => {
    const command = join(project, "adapter");
    await symlink(process.execPath, command);
    await writeFile(
      join(project, ".acpxrc.json"),
      JSON.stringify({ agents: { codex: { argv: [command, peer] } } }),
    );
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ maxSessions: 1 }),
    );
    const paused = await pausedRunner("registered", "--installed-only");
    try {
      await rm(command);
    } finally {
      await writeFile(`${paused.marker}.go`, "");
    }
    await run(["sessions", "wait", paused.id, "--timeout-ms", "10000"]);
    expect((await Bun.file(paused.path).json()).session).toMatchObject({
      status: "failed",
      failure: { code: "target_not_installed" },
      promptDelivered: false,
      acpSessionId: null,
    });
  },
);

test("two registered detached waiters race for one stale slot", async () => {
  await adapter(heldPeer);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ maxSessions: 1 }),
  );
  const a = await pausedRunner("registered"),
    b = await pausedRunner("registered");
  const slot = join(home, "slots/local/global/0");
  try {
    for (const runner of [a, b])
      expect((await Bun.file(runner.path).json()).session).toMatchObject({
        status: "queued",
        runStartedAt: null,
      });
    expect(await Bun.file(slot).exists()).toBe(false);
    await mkdir(join(home, "slots/local/global"), { recursive: true });
    await writeFile(
      slot,
      JSON.stringify({ sessionId: randomUUID(), owner: {}, adapter: null }),
    );
    await Promise.all([a, b].map((r) => writeFile(`${r.marker}.go`, "")));
    const deadline = Date.now() + 5000;
    while (
      !(await Bun.file(a.path).json()).session.acpSessionId &&
      Date.now() < deadline
    )
      await delay(20);
    expect((await Bun.file(slot).json()).sessionId).toBe(a.id);
    expect((await Bun.file(b.path).json()).session).toMatchObject({
      status: "queued",
      adapterProcess: null,
    });
    await json(["sessions", "stop", a.id]);
    await writeFile(join(project, "release"), "");
    expect(
      (await json(["sessions", "wait", b.id, "--timeout-ms", "6000"]))
        .sessions[0].status,
    ).toBe("completed");
  } finally {
    for (const r of [a, b]) await writeFile(`${r.marker}.go`, "");
    await writeFile(join(project, "release"), "");
  }
});

const groupArgs = [
  "dispatch",
  "--detach",
  "--group",
  "compare",
  "--cwd",
  "project dir",
];
const groupWait = [
  "sessions",
  "wait",
  "--group",
  "compare",
  "--timeout-ms",
  "10000",
];
test("group receipt, stdin, selections, results and immutable membership", async () => {
  await writeFile(
    join(project, ".acpxrc.json"),
    JSON.stringify({
      agents: Object.fromEntries(
        ["codex", "claude"].map((id) => [
          id,
          { argv: [process.execPath, peer, id] },
        ]),
      ),
    }),
  );
  const flags = [
    ...groupArgs,
    "--target",
    "codex,model=alternate[effort=high],effort=high",
    "--target",
    "claude,model=standard,effort=low",
    "--result-dir",
    "answers",
  ];
  const receipt = await run(flags, "one brief");
  expect(receipt.code, receipt.err).toBe(0);
  const { participants } = JSON.parse(receipt.out);
  const names = ["1-codex", "2-claude"];
  expect(participants.map((p: { label: string }) => p.label)).toEqual(names);
  const claimPath =
    (await readdir(join(home, "groups"))).find((p) => p.endsWith(".json")) ??
    "";
  const claim = await Bun.file(join(home, "groups", claimPath)).json();
  expect(claim.phase).toBe("final");
  expect(claim.members.map((m: { sessionId: string }) => m.sessionId)).toEqual(
    participants.map((p: { sessionId: string }) => p.sessionId),
  );
  const result = await json([...groupWait, "--include-response"]);
  expect(result.group).toEqual({
    id: "compare",
    size: 2,
    completed: 2,
    failed: 0,
    interrupted: 0,
  });
  for (const [i, s] of result.sessions.entries()) {
    expect(s).toMatchObject({
      id: participants[i].sessionId,
      target: i ? "claude" : "codex",
      group: { id: "compare", label: names[i], index: i + 1, size: 2 },
      reportedModelSource: "unavailable",
      selection: {
        confirmed: {
          model: i ? "standard" : "alternate[effort=high]",
          effort: i ? "low" : "high",
        },
      },
    });
    expect(JSON.parse(s.response).instruction).toBe("one brief");
    expect(
      await Bun.file(join(home, "answers", `compare.${names[i]}.md`)).text(),
    ).toBe(s.response);
  }
  expect(
    (await json(["sessions", "list", "--group", "compare"])).sessions.map(
      (s: { id: string }) => s.id,
    ),
  ).toEqual(participants.map((p: { sessionId: string }) => p.sessionId));
  expect((await run(flags, "again")).code).toBe(1);
  expect((await json(["sessions", "list"])).sessions.length).toBe(2);
  const records = await readdir(join(home, "sessions"));
  await rm(
    join(home, "sessions", records.find((n) => n.endsWith(".json")) ?? ""),
  );
  expect((await run(groupWait)).err).toContain("was not found");
});
test("group wait delivers completed and failed runs together", async () => {
  await adapter(peer);
  await json([
    ...groupArgs,
    "--target",
    "codex",
    "--target",
    "codex,model=unknown",
    "--prompt",
    "go",
  ]);
  const { group, sessions } = await json(groupWait);
  expect(group).toMatchObject({ completed: 1, failed: 1 });
  expect(sessions.map((s: { status: string }) => s.status)).toEqual([
    "completed",
    "failed",
  ]);
});
test("group request collision aborts every worker and preserves the unrelated session", async () => {
  await adapter(peer);
  const ordinary = await json([
    ...foreground,
    "--request-id",
    "compare.1-codex",
    "--prompt",
    "ordinary",
    "--output",
    "json",
  ]);
  const res = await run([
    ...groupArgs,
    "--target",
    "codex,model=standard,effort=low",
    "--target",
    "codex",
    "--prompt",
    "never sent",
  ]);
  expect(res.code).toBe(1);
  const { sessions, group } = await json([
    ...groupWait,
    "--result-dir",
    "failed-files",
  ]);
  expect(group.failed).toBe(2);
  expect(sessions[0]).toEqual({
    sessionId: expect.any(String),
    group: { id: "compare", label: "1-codex", index: 1, size: 2 },
    target: "codex",
    status: "failed",
    registrationError: expect.stringContaining("already exists"),
    selection: {
      requested: { model: "standard", effort: "low" },
      confirmed: { model: null, effort: null },
    },
    reportedModelSource: "unavailable",
    resultFile: null,
    resultFileSource: null,
  });
  expect(sessions[0].sessionId).not.toBe(ordinary.sessionId);
  expect(sessions[1]).toMatchObject({
    status: "failed",
    error: "Dispatch IPC channel closed.",
    turnNumber: null,
  });
  expect(
    await Bun.file(join(home, "failed-files", "compare.1-codex.md")).exists(),
  ).toBe(false);
});
test("group rejects unsafe writes, named worktrees and invalid labels before claim", async () => {
  for (const flags of [
    ["--target", "codex", "--target", "codex", "--allow", "delete"],
    ["--target", "codex", "--target", "codex", "--worktree", "named"],
    ["--target", "codex,label=lock", "--target", "codex"],
    ["--target", "codex,label=One", "--target", "codex,label=one"],
  ])
    expect(
      (await run([...groupArgs, ...flags, "--prompt", "unused"])).code,
    ).toBe(1);
  expect(await readdir(home)).not.toContain("groups");
});
test.each([1, 2])(
  "group admission runs %i members before the next release",
  async (limit) => {
    await adapter(peer);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        maxSessions: limit,
        maxSessionsPerTarget: { codex: limit },
      }),
    );
    const args = Array.from({ length: limit + 1 }, () => [
      "--target",
      "codex",
    ]).flat();
    const preload = join(home, "tickets.cjs");
    await writeFile(
      preload,
      `
      const fs=require("node:fs/promises");
      const rename=fs.rename;
      fs.rename=async function(from,to) {
        if(to.includes("/groups/") && to.endsWith(".json")) {
          const records=await Promise.all((await fs.readdir("sessions")).filter(n=>n.endsWith(".json")).map(async n=>JSON.parse(await fs.readFile("sessions/"+n)).session));
          const tickets=await fs.readdir("queue/local");
          await fs.writeFile("registration.json",JSON.stringify({records,tickets}));
        }
        return rename(from,to);
      };
      require("node:module").syncBuiltinESMExports();
    `,
    );
    const registered = await run(
      [...groupArgs, ...args, "--prompt", "hold after usage"],
      "",
      { env: { NODE_OPTIONS: `--require "${preload}"` } },
    );
    expect(registered.code, registered.err).toBe(0);
    const { participants } = JSON.parse(registered.out);
    const { records, tickets } = await Bun.file(
      join(home, "registration.json"),
    ).json();
    expect(records.map((s: { status: string }) => s.status)).toEqual(
      Array(limit + 1).fill("queued"),
    );
    expect(tickets.sort().map((n: string) => n.slice(16, -5))).toEqual(
      participants.map((p: { sessionId: string }) => p.sessionId),
    );
    expect(participants.every((p: { queue?: object }) => !!p.queue)).toBe(true);
    try {
      let states: string[] = [];
      for (let i = 0; i < 30; i++) {
        const { sessions } = await json([
          "sessions",
          "list",
          "--group",
          "compare",
        ]);
        states = sessions.map((s: { status: string }) => s.status);
        if (states.filter((s) => s === "running").length === limit) break;
        await delay(50);
      }
      expect(states).toEqual([...Array(limit).fill("running"), "queued"]);
      const timeout = await run(replaceOption(groupWait, "--timeout-ms", "80"));
      expect(timeout.code).toBe(1);
      expect(timeout.out).toBe("");
      expect(timeout.err).toContain(`${limit + 1}-codex`);
      await json(["sessions", "stop", participants[0].sessionId]);
      const partial = await json([...groupWait, "--any"]);
      expect(partial.group.interrupted).toBe(1);
      for (let i = 0; i < 30; i++) {
        const { sessions } = await json([
          "sessions",
          "list",
          "--group",
          "compare",
        ]);
        if (sessions.at(-1).status === "running") break;
        await delay(50);
      }
      expect(
        (await json(["sessions", "list", "--group", "compare"])).sessions.at(-1)
          .status,
      ).toBe("running");
    } finally {
      await json(["sessions", "stop", "--group", "compare"]);
      await json(groupWait);
    }
  },
);

test.each(["before claim", "before member", "after member"])(
  "group parent killed %s publication",
  async (stage) => {
    await adapter(peer);
    const preload = join(home, "publication.cjs");
    const marker = join(home, "reached");
    const release = join(home, "release");
    await writeFile(
      preload,
      `
    const fs=require("node:fs/promises");
    const sync=require("node:fs");
    const worker=process.argv[2]==="_dispatch-worker";
    const stage=${JSON.stringify(stage)};
    const link=fs.link, mkdir=fs.mkdir, rename=fs.rename;
    async function barrier() {
      await fs.writeFile(${JSON.stringify(marker)},String(process.pid));
      while(!sync.existsSync(${JSON.stringify(release)})) await new Promise(r=>setTimeout(r,20));
    }
    fs.link=async function(from,to) {
      if(stage==="before claim" && to.includes("/groups/") && to.endsWith(".json")) await barrier();
      return link(from,to);
    };
    fs.mkdir=async function(dir,...args) {
      if(worker && stage==="before member" && dir.endsWith("/groups")) await barrier();
      return mkdir(dir,...args);
    };
    fs.rename=async function(from,to) {
      if(!worker && stage==="after member" && to.includes("/groups/") && to.endsWith(".json")) await barrier();
      return rename(from,to);
    };
    if(worker) process.on("exit",code=>sync.writeFileSync("exit-"+process.pid,String(code)));
    require("node:module").syncBuiltinESMExports();
  `,
    );
    const parent = Bun.spawn(
      [
        "node",
        cli,
        ...groupArgs,
        "--target",
        "codex",
        "--target",
        "codex",
        "--prompt",
        "never sent",
      ],
      {
        cwd: home,
        env: {
          ...process.env,
          ...noCaller,
          CLAUDE_CODE_SESSION_ID: "launch-conversation",
          TAUBE_DISPATCHER: "caller",
          LOSOFT_TAUBE_HOME: home,
          HOME: home,
          NODE_OPTIONS: `--require "${preload}"`,
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    try {
      for (let i = 0; i < 500 && !(await Bun.file(marker).exists()); i++)
        await delay(20);
      expect(await Bun.file(marker).exists()).toBe(true);
      parent.kill("SIGKILL");
      await parent.exited;
      if (stage === "before claim") {
        const files = await readdir(join(home, "groups"));
        expect(files.some((n) => n.endsWith(".json"))).toBe(false);
        expect(files.some((n) => n.endsWith(".tmp"))).toBe(true);
        return;
      }
      const { group, sessions } = await json([
        "sessions",
        "wait",
        "--group",
        "compare",
      ]);
      expect(group.failed).toBe(2);
      for (const s of sessions) {
        if (stage === "before member")
          expect(s.registrationError).toBe("Registration did not complete.");
        else
          expect(s).toMatchObject({
            status: "failed",
            error: "Dispatch IPC channel closed.",
          });
      }
      if (stage === "before member") {
        const pid = await Bun.file(marker).text();
        await writeFile(release, "");
        const exit = join(home, `exit-${pid}`);
        for (let i = 0; i < 300 && !(await Bun.file(exit).exists()); i++)
          await delay(20);
        expect(await readFile(exit, "utf8")).toBe("1");
        expect((await json(["sessions", "list"])).sessions).toEqual([]);
      }
    } finally {
      parent.kill();
      await writeFile(release, "");
      await parent.exited;
    }
  },
);
test("group permission requests identify the deciding channel", async () => {
  await adapter(peer);
  const { participants } = await json([
    ...groupArgs,
    "--target",
    "codex",
    "--target",
    "codex",
    "--permission-mode",
    "caller",
    "--shared-cwd",
    "--prompt",
    "caller permission",
  ]);
  try {
    const received = new Set<string>();
    for (let i = 0; i < 3 && received.size < 2; i++) {
      const { requests } = await json([
        "sessions",
        "permissions",
        "--group",
        "compare",
        "--wait",
      ]);
      for (const r of requests) {
        expect(r).toMatchObject({
          label: participants.find(
            (p: { sessionId: string }) => p.sessionId === r.sessionId,
          ).label,
          target: "codex",
          model: "standard",
          effort: "low",
        });
        await json([
          "sessions",
          "permission",
          r.sessionId,
          r.requestId,
          "--cancel",
        ]);
        received.add(r.sessionId);
      }
    }
    expect(received.size).toBe(2);
  } finally {
    await json(groupWait);
  }
});

test("group guides describe target selection and explicit loser disposal", async () => {
  for (const guide of [
    "taube-dispatch/SKILL.md",
    "taube-docs/references/parallel-jobs.md",
  ]) {
    const text = await readFile(
      join(root, "plugins/taube/skills", guide),
      "utf8",
    );
    for (const term of [
      "--target '",
      "sessions wait --group",
      "--remove-worktree ID --discard-commits",
      "--remove-worktree ID --discard-commits --apply",
    ])
      expect(text).toContain(term);
  }
});

test("group preflights configured write access and reports member CLI overrides", async () => {
  await adapter(peer);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      defaults: {
        permissionMode: "caller",
        targets: { codex: { model: "alternate", effort: "high" } },
      },
    }),
  );
  const args = [
    ...groupArgs,
    "--target",
    "codex,model=standard,effort=low",
    "--target",
    "codex",
    "--prompt",
    "done",
  ];
  const denied = await run(args);
  expect(denied.err).toContain("Write-capable");
  expect(await Bun.file(join(home, "groups", "compare.json")).exists()).toBe(
    false,
  );
  const group = await json([...args, "--shared-cwd"]);
  expect(group.participants[0].dispatchDefaults.sources.model).toBe("cli");
  expect(group.participants[0].dispatchDefaults.values.effort).toBe("low");
  expect(group.participants[1].dispatchDefaults.sources.model).toBe("target");
  await json(groupWait);
});
